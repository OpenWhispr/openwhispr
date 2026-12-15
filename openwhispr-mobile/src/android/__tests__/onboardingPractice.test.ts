import { PermissionsAndroid } from 'react-native';
import { AccountRequiredError } from '@/android/shared/lib/accountRequiredError';
import {
  PracticeRecorder,
  practiceFailure,
  requestMicrophone,
} from '../onboarding/practiceRecorder';
import { onboardingEnglish } from '../onboarding/strings';
import { onboardingTranslations } from '../onboarding/translations';

const mockStart = jest.fn(async () => {});
const mockStop = jest.fn(async (_cancel: boolean) => ({
  uri: 'file:///cache/practice.wav',
  durationMs: 1800,
  noSpeech: false,
}));
const mockProcess = jest.fn(async () => 'Hey, are we still on for dinner tonight?');
const mockDelete = jest.fn(async () => {});

jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    startRecording: () => mockStart(),
    stopRecording: (cancel: boolean) => mockStop(cancel),
  },
}));
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: (...args: unknown[]) => mockDelete(...(args as [])),
}));
const mockEnsureAnonymous = jest.fn(async () => {});
let mockSessionCookie: string | null = 'session=anon';
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => ({
      sessionCookie: mockSessionCookie,
      ensureAnonymousSession: () => mockEnsureAnonymous(),
    }),
  },
}));
jest.mock('../pipeline', () => ({
  createAndroidJob: (mode: string, target?: string, selection?: string) => ({
    mode,
    target,
    selection,
    route: { provider: 'local' },
  }),
  processAndroidAudio: (...args: unknown[]) => mockProcess(...(args as [])),
}));

const EXPECTED_PRACTICE_ROUTE = {
  provider: 'cloud',
  cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
  agentRoute: { mode: 'openwhispr', scope: 'agent' },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSessionCookie = 'session=anon';
});

describe('practice recorder', () => {
  it('records in the app and runs the dictation pipeline on the recording', async () => {
    const recorder = new PracticeRecorder();
    await recorder.start();
    expect(recorder.active).toBe(true);
    await expect(recorder.finish()).resolves.toBe('Hey, are we still on for dinner tonight?');
    expect(mockStop).toHaveBeenCalledWith(false);
    expect(mockProcess).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///cache/practice.wav' }),
      expect.objectContaining({
        mode: 'dictate',
        route: EXPECTED_PRACTICE_ROUTE,
      }),
      expect.any(Object),
      expect.any(Function),
    );
    expect(mockDelete).toHaveBeenCalledWith('file:///cache/practice.wav', { idempotent: true });
    expect(recorder.active).toBe(false);
  });

  it('runs Practice 2 as a single Cloud Assistant request without a second formatting pass', async () => {
    mockProcess.mockResolvedValueOnce(
      'Hi Tim,\n\nCould we move our call to Friday at 4pm?\n\nThanks',
    );
    const recorder = new PracticeRecorder();
    await recorder.start();
    await expect(recorder.finishWrite()).resolves.toBe(
      'Hi Tim,\n\nCould we move our call to Friday at 4pm?\n\nThanks',
    );
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(mockProcess).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        mode: 'write',
        route: EXPECTED_PRACTICE_ROUTE,
      }),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('runs Practice 3 as Edit selection on Cloud for the selected text only', async () => {
    const recorder = new PracticeRecorder();
    await recorder.start();
    await recorder.finishEdit('Could we move our call?', 'Spanish');
    expect(mockProcess).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        mode: 'edit',
        selection: 'Could we move our call?',
        route: EXPECTED_PRACTICE_ROUTE,
      }),
      expect.any(Object),
      expect.any(Function),
    );
    expect(mockDelete).toHaveBeenCalled();
  });

  it('awaits ensureAnonymousSession before Cloud transcription when sessionCookie is still missing', async () => {
    mockSessionCookie = null;
    const recorder = new PracticeRecorder();
    await recorder.start();
    await recorder.finish();
    expect(mockEnsureAnonymous).toHaveBeenCalledTimes(1);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it('preserves surrounding whitespace on Practice 3 Edit selection replacements', async () => {
    mockProcess.mockResolvedValueOnce('more friendly ');
    const recorder = new PracticeRecorder();
    await recorder.start();
    await expect(recorder.finishEdit('friendly ', 'Spanish')).resolves.toBe('more friendly ');
  });

  it('throws the recording away on cancel', async () => {
    const recorder = new PracticeRecorder();
    await recorder.start();
    await recorder.cancel();
    expect(mockStop).toHaveBeenCalledWith(true);
    expect(mockProcess).not.toHaveBeenCalled();
    expect(mockDelete).toHaveBeenCalled();
  });

  it('does nothing on cancel when nothing is recording', async () => {
    await new PracticeRecorder().cancel();
    expect(mockStop).not.toHaveBeenCalled();
  });

  it('still deletes the audio when the pipeline fails', async () => {
    mockProcess.mockRejectedValueOnce(new Error('offline'));
    const recorder = new PracticeRecorder();
    await recorder.start();
    await expect(recorder.finish()).rejects.toThrow('offline');
    expect(mockDelete).toHaveBeenCalled();
  });
});

describe('practice recorder, starting twice', () => {
  it('shares one start when the bubble is tapped again while it starts', async () => {
    let open = () => {};
    mockStart.mockImplementationOnce(() => new Promise<void>((resolve) => (open = resolve)));
    const recorder = new PracticeRecorder();
    const first = recorder.start();
    const second = recorder.start();
    expect(recorder.busy).toBe(true);
    open();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(recorder.active).toBe(true);
  });

  it('does not start again once listening', async () => {
    const recorder = new PracticeRecorder();
    await recorder.start();
    await expect(recorder.start()).resolves.toBe(true);
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('ends a recording nothing owns and starts its own', async () => {
    mockStart.mockRejectedValueOnce(
      new Error(
        "Call to function 'AndroidDictation.startRecording' has been rejected.\n→ Caused by: java.lang.IllegalStateException: A recording is already active.",
      ),
    );
    const recorder = new PracticeRecorder();
    await expect(recorder.start()).resolves.toBe(true);
    expect(mockStop).toHaveBeenCalledWith(true);
    expect(mockDelete).toHaveBeenCalledWith('file:///cache/practice.wav', { idempotent: true });
    expect(mockStart).toHaveBeenCalledTimes(2);
    expect(recorder.active).toBe(true);
  });

  it('leaves another recording alone (the bubble is busy) and fails plainly', async () => {
    mockStart.mockRejectedValueOnce(new Error('Finish your current recording first.'));
    const recorder = new PracticeRecorder();
    await expect(recorder.start()).rejects.toThrow('Finish your current recording first.');
    expect(mockStop).not.toHaveBeenCalled();
    expect(recorder.busy).toBe(false);
  });

  it('stops a recording that opens after the screen cancelled it', async () => {
    let open = () => {};
    mockStart.mockImplementationOnce(() => new Promise<void>((resolve) => (open = resolve)));
    const recorder = new PracticeRecorder();
    const starting = recorder.start();
    const cancelling = recorder.cancel();
    open();
    await expect(starting).resolves.toBe(false);
    await cancelling;
    expect(mockStop).toHaveBeenCalledWith(true);
    expect(recorder.busy).toBe(false);
  });
});

describe('practice failure copy', () => {
  const t = (
    key: 'noSpeech' | 'practiceFailed' | 'noSpeechHold' | 'practiceFailedHold' | 'practiceSignIn',
  ) => onboardingEnglish[key];
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  afterAll(() => warn.mockRestore());

  it('never shows the native exception', () => {
    const text = practiceFailure(
      t,
      new Error(
        "Call to function 'AndroidDictation.startRecording' has been rejected.\n→ Caused by: java.lang.IllegalStateException: A recording is already active.",
      ),
    );
    expect(text).toBe('That didn’t work. Tap the bubble to try again.');
    expect(text).not.toMatch(/AndroidDictation|Exception|already active/);
  });

  it('says it heard nothing when there was no speech', () => {
    expect(practiceFailure(t, new Error('We didn’t hear any speech.'))).toBe(
      onboardingEnglish.noSpeech,
    );
  });

  it('tells the hold practices to hold the bubble, since a tap there only nudges', () => {
    expect(practiceFailure(t, new Error('We didn’t hear any speech.'), 'hold')).toBe(
      onboardingEnglish.noSpeechHold,
    );
    expect(practiceFailure(t, new Error('HTTP 500'), 'hold')).toBe(
      onboardingEnglish.practiceFailedHold,
    );
    expect(onboardingEnglish.noSpeechHold).toMatch(/Hold the bubble/);
    expect(onboardingEnglish.practiceFailedHold).toMatch(/Hold the bubble/);
  });

  it('explains ACCOUNT_REQUIRED and points at Skip once the anonymous onboarding tries are spent', () => {
    expect(practiceFailure(t, new AccountRequiredError(), 'hold')).toBe(
      onboardingEnglish.practiceSignIn,
    );
    expect(
      practiceFailure(
        t,
        Object.assign(new Error('Create an account to use this feature'), {
          status: 403,
          code: 'ACCOUNT_REQUIRED',
        }),
        'hold',
      ),
    ).toBe(onboardingEnglish.practiceSignIn);
    expect(onboardingEnglish.practiceSignIn).not.toMatch(/try again/i);
    // Practice 1 (tap) and transient missing-session messages stay retryable rather than blaming the assistant.
    expect(
      practiceFailure(
        t,
        new Error('Not authenticated. Please sign in to use cloud transcription.'),
      ),
    ).toBe(onboardingEnglish.practiceFailed);
    expect(
      practiceFailure(
        t,
        new Error('Not authenticated. Please sign in to use cloud transcription.'),
        'hold',
      ),
    ).toBe(onboardingEnglish.practiceFailedHold);
  });

  it('translates practiceSignIn and keeps neutral sample email sign-offs across all 10 locales', () => {
    expect(onboardingEnglish.editEmailSample).not.toMatch(/Josh/);
    for (const [locale, bundle] of Object.entries(onboardingTranslations)) {
      expect(bundle.practiceSignIn?.trim().length).toBeGreaterThan(0);
      expect(bundle.editEmailSample).not.toMatch(/Josh|Джош|جوش/);
      expect(locale.length).toBeGreaterThan(0);
    }
  });
});

describe('microphone request', () => {
  it('skips the dialog when access is already granted', async () => {
    jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(true);
    const request = jest.spyOn(PermissionsAndroid, 'request');
    await expect(requestMicrophone()).resolves.toBe('granted');
    expect(request).not.toHaveBeenCalled();
  });

  it('reports a permanent refusal so the screen can offer Settings', async () => {
    jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(false);
    jest
      .spyOn(PermissionsAndroid, 'request')
      .mockResolvedValue(PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN);
    await expect(requestMicrophone()).resolves.toBe('blocked');
  });
});
