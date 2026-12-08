jest.mock('@/lib/authClient', () => ({ getCachedSession: () => null }));
jest.mock('@/lib/keyboardInferenceRoute', () => ({
  snapshotKeyboardInferenceRoute: jest.fn(),
  readKeyboardInferenceRoute: jest.fn(() => ({ provider: 'cloud' })),
  readKeyboardProviderResult: jest.fn(),
  clearKeyboardProviderRecovery: jest.fn(),
}));
jest.mock('@/lib/inferenceRouting', () => ({
  snapshotTranscriptionJob: () => ({ provider: 'cloud' }),
}));
import { Linking } from 'react-native';
import { act, renderHook, waitFor } from '@testing-library/react-native';

type RecordingStoppedEvent = {
  fileUri: string;
  fileName: string;
  mimeType: string;
  recordingFormat: string;
  jobId: string;
  fileSizeBytes: number;
  recordingDurationMs: number;
};

const mockHandoffStoreState = {
  isActive: false,
  setActive: jest.fn(),
  setCheckingInitialUrl: jest.fn(),
  setNoSpeechDetected: jest.fn(),
  setTranscribing: jest.fn(),
  setReturnState: jest.fn(),
  reset: jest.fn(),
};
const mockSubscription = { remove: jest.fn() };
const mockMarkRecoveryDeepLink = jest.fn();
const mockMarkKeyboardSettingsLink = jest.fn();
const mockAddTranscript = jest.fn();
const mockAddFailedTranscript = jest.fn();
const mockCleanupTranscript = jest.fn();
const mockTranscribeAndCleanup = jest.fn();
const mockTranscribe = jest.fn();
const mockRetainTranscriptAudio = jest.fn();
const mockAnalyzeSpeechActivity = jest.fn();
let mockRecordingStoppedListener: ((event: RecordingStoppedEvent) => Promise<void>) | undefined;
let mockBackgroundStartedListener: (() => void) | undefined;

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    getItem: jest.fn(() => null),
    setItem: jest.fn(),
    removeItem: jest.fn(),
    setKeyboardStatus: jest.fn(),
    markKeyboardTiming: jest.fn(),
    endProcessingTask: jest.fn(),
    startNativeRecording: jest.fn(() => true),
    returnToPreviousApp: jest.fn(),
    stopNativeRecording: jest.fn(),
    markHotkeyJsReady: jest.fn(),
  },
  APP_GROUP_KEYS: {
    KEYBOARD_RECORDING_JOB_ID: 'keyboard_recording_job_id',
    KEYBOARD_RECORDING_FORMAT: 'keyboard_recording_format',
    KEYBOARD_HANDOFF_INTENT_AT_MS: 'keyboard_handoff_intent_at_ms',
    KEYBOARD_PENDING_TRANSCRIPT: 'keyboard_pending_transcript',
    KEYBOARD_PENDING_TRANSCRIPT_JOB_ID: 'keyboard_pending_transcript_job_id',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT: 'keyboard_orphaned_raw_transcript',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID: 'keyboard_orphaned_raw_transcript_job_id',
    KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID: 'keyboard_orphaned_transcript_cleaned_job_id',
    KEYBOARD_TRANSCRIPTION_ERROR: 'keyboard_transcription_error',
    KEYBOARD_CANCEL_REQUESTED: 'keyboard_cancel_requested',
    KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED: 'keyboard_compressed_audio_unsupported',
    KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED_AT_MS: 'keyboard_compressed_audio_unsupported_at_ms',
    HOTKEY_JS_READY_AT_MS: 'hotkey_js_ready_at_ms',
  },
  addRecordingStoppedListener: (listener: (event: RecordingStoppedEvent) => Promise<void>) => {
    mockRecordingStoppedListener = listener;
    return mockSubscription;
  },
  addRecordingErrorListener: () => mockSubscription,
  addBackgroundRecordingStartedListener: (listener: () => void) => {
    mockBackgroundStartedListener = listener;
    return mockSubscription;
  },
  addKeyboardStatusChangedListener: () => mockSubscription,
  addAgentActionListener: () => mockSubscription,
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { setDictationMode: jest.fn(), startSession: jest.fn() },
}));
jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: { getState: () => mockHandoffStoreState },
}));
jest.mock('@/store/useKeyboardRecoveryStore', () => ({
  useKeyboardRecoveryStore: {
    getState: () => ({ markRecoveryDeepLink: mockMarkRecoveryDeepLink }),
  },
}));
jest.mock('@/lib/keyboardSettingsLink', () => ({
  KEYBOARD_SETTINGS_ROUTE: 'keyboard-settings',
  markKeyboardSettingsLink: () => mockMarkKeyboardSettingsLink(),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: {
    getState: () => ({
      addTranscript: mockAddTranscript,
      addFailedTranscript: mockAddFailedTranscript,
      transcripts: [],
      load: jest.fn(),
    }),
  },
}));
const mockAuthState = { isInitialized: true };
const mockAuthListeners = new Set<(state: typeof mockAuthState) => void>();
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => mockAuthState,
    subscribe: (listener: (state: typeof mockAuthState) => void) => {
      mockAuthListeners.add(listener);
      return () => mockAuthListeners.delete(listener);
    },
  },
}));
jest.mock('@/store/useSnippetsStore', () => ({
  useSnippetsStore: { getState: () => ({ snippets: [] }) },
}));
jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: {
    prepareLocal: jest.fn(() => Promise.resolve()),
    transcribe: (...args: unknown[]) => mockTranscribe(...args),
  },
  isLocalModelMissingError: () => false,
}));
jest.mock('@/services/agent/AgentComposerService', () => ({
  generateForJob: jest.fn(),
  handleAgentAction: jest.fn(),
}));
jest.mock('@/lib/cleanupTranscript', () => ({
  cleanupTranscript: (...args: unknown[]) => mockCleanupTranscript(...args),
}));
jest.mock('@/lib/transcribeAndCleanup', () => ({
  transcribeAndCleanup: (...args: unknown[]) => mockTranscribeAndCleanup(...args),
}));
jest.mock('@/lib/keyboardToneSync', () => ({
  snapshotKeyboardTone: jest.fn(),
  readKeyboardToneSnapshot: jest.fn(() => null),
}));
// The translation sync reads the dictionary store through the direct-dictation inputs, which
// opens the notes database; translateTranscript pulls in the router through accountAccess.
jest.mock('@/lib/keyboardTranslationSync', () => ({
  snapshotKeyboardTranslation: jest.fn(() => null),
  readKeyboardTranslationSnapshot: jest.fn(() => null),
}));
jest.mock('@/lib/translateTranscript', () => ({
  translateTranscript: jest.fn(async (text: string) => ({ text, translated: false })),
}));
jest.mock('@/lib/keyboardAgentSync', () => ({
  snapshotKeyboardAgentRequest: jest.fn(() => null),
  readKeyboardAgentJob: jest.fn(() => null),
  clearKeyboardAgentJob: jest.fn(),
  consumeKeyboardAgentAction: jest.fn(() => null),
}));
jest.mock('@/lib/snippets', () => ({ expandSnippets: (text: string) => text }));
jest.mock('@/lib/speechActivity', () => ({
  analyzeSpeechActivity: (...args: unknown[]) => mockAnalyzeSpeechActivity(...args),
  serializeSpeechActivityMetrics: jest.fn(() => ({})),
}));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: () => 'en',
}));
jest.mock('@/lib/transcriptionErrors', () => ({
  toFriendlyTranscriptionErrorMessage: (error: unknown) => String(error),
}));
jest.mock('@/lib/transcriptAudio', () => ({
  deleteManagedTranscriptAudio: jest.fn(async () => undefined),
  retainTranscriptAudio: (...args: unknown[]) => mockRetainTranscriptAudio(...args),
}));
jest.mock('@/lib/permissions', () => ({ isNoSpeechError: () => false }));
jest.mock('expo-application', () => ({ applicationId: 'com.gizmolabs.openwhispr' }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
let mockProductEvents: ReturnType<typeof createProductEventsCaptureRig>;
jest.mock('@/lib/productEvents', () => ({
  ...jest.requireActual('@/lib/productEvents'),
  captureDictationContext: () => mockProductEvents.events.captureDictationContext(),
  recordDictationCompleted: jest.fn(
    (dictation: Parameters<typeof recordDictationCompleted>[0]): void => {
      mockProductEvents.pending.push(mockProductEvents.events.recordDictationCompleted(dictation));
    },
  ),
}));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: async (_algorithm: string, value: string): Promise<string> =>
    jest.requireActual('node:crypto').createHash('sha256').update(value).digest('hex'),
  randomUUID: jest.requireActual('node:crypto').randomUUID,
}));

import { AppGroupStorage } from '../../../modules/app-group-storage/src';
import {
  readKeyboardProviderResult,
  readKeyboardInferenceRoute,
  clearKeyboardProviderRecovery,
  snapshotKeyboardInferenceRoute,
} from '@/lib/keyboardInferenceRoute';
import { readKeyboardAgentJob, snapshotKeyboardAgentRequest } from '@/lib/keyboardAgentSync';
import { withActiveProviderJob } from '@/lib/providerJobActivity';
import { recordDictationCompleted } from '@/lib/productEvents';
import { readKeyboardTranslationSnapshot } from '@/lib/keyboardTranslationSync';
import { translateTranscript } from '@/lib/translateTranscript';
import { useKeyboardHandoff } from '../useKeyboardHandoff';
import {
  CAPTURE_ACCOUNT,
  NEXT_ACCOUNT,
  createProductEventsCaptureRig,
} from './helpers/productEventsCaptureRig';

const storage = AppGroupStorage as unknown as {
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
  setKeyboardStatus: jest.Mock;
  startNativeRecording: jest.Mock;
  stopNativeRecording: jest.Mock;
  returnToPreviousApp: jest.Mock;
  markHotkeyJsReady: jest.Mock;
};

function mountWithInitialUrl(url: string) {
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(url);
  jest.spyOn(Linking, 'addEventListener').mockReturnValue(mockSubscription as never);
  return renderHook(() => useKeyboardHandoff());
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mockProductEvents = createProductEventsCaptureRig();
  mockAddTranscript.mockResolvedValue(undefined);
  jest.clearAllMocks();
  // clearAllMocks keeps mockReturnValue overrides; reset the ones tests override.
  (readKeyboardProviderResult as jest.Mock).mockReset();
  (readKeyboardInferenceRoute as jest.Mock).mockImplementation(() => ({ provider: 'cloud' }));
  (readKeyboardAgentJob as jest.Mock).mockReturnValue(null);
  storage.getItem.mockReturnValue(null);
  storage.setItem.mockReset().mockReturnValue(true);
  storage.startNativeRecording.mockReturnValue(true);
  storage.returnToPreviousApp.mockResolvedValue({ status: 'opened', hostName: 'Slack' });
  mockCleanupTranscript.mockResolvedValue('clean transcript');
  mockTranscribeAndCleanup.mockResolvedValue({
    text: 'clean transcript',
    originalText: 'raw transcript',
    transcription: { text: 'raw transcript', duration: 1, provider: 'cloud' },
  });
  mockRetainTranscriptAudio.mockResolvedValue('file://retained.m4a');
  mockAnalyzeSpeechActivity.mockResolvedValue(null);
  mockRecordingStoppedListener = undefined;
  mockAuthState.isInitialized = true;
  mockAuthListeners.clear();
});

afterEach(async (): Promise<void> => {
  await mockProductEvents.settle();
  jest.restoreAllMocks();
});

describe('useKeyboardHandoff — keyboard-full-access route', () => {
  // The recovery deep link belongs to expo-router. It reaches this hook like any
  // other openwhispr:// URL, and must fall straight through: a keyboard with no
  // Full Access has nothing to record with.
  it('starts no recording and writes no handoff state', async () => {
    mountWithInitialUrl('openwhispr://keyboard-full-access?source=keyboard');

    await waitFor(() => expect(mockHandoffStoreState.setCheckingInitialUrl).toHaveBeenCalled());

    expect(storage.startNativeRecording).not.toHaveBeenCalled();
    expect(storage.setKeyboardStatus).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(mockHandoffStoreState.setActive).not.toHaveBeenCalled();
  });

  // The one side effect this route does own. Without it a concurrent warm resume
  // replaces the recovery screen with Home before the user ever sees it.
  it('stamps the recovery store so the warm resume cannot bounce the screen', async () => {
    mountWithInitialUrl('openwhispr://keyboard-full-access?source=keyboard');

    await waitFor(() => expect(mockMarkRecoveryDeepLink).toHaveBeenCalled());
  });

  // Control: the same harness on the dictation route does start a job, so the
  // assertions above are about the route and not about broken mocks.
  it('still starts a recording for the dictation route', async () => {
    mountWithInitialUrl('openwhispr://keyboard-dictation?source=keyboard');

    await waitFor(() => expect(storage.startNativeRecording).toHaveBeenCalled());
    expect(storage.setKeyboardStatus).toHaveBeenCalledWith('recording', null);
    expect(mockMarkRecoveryDeepLink).not.toHaveBeenCalled();
    expect(mockMarkKeyboardSettingsLink).not.toHaveBeenCalled();
  });
});

describe('useKeyboardHandoff — keyboard-settings route', () => {
  // Keyboard Settings… opens the Keyboard screen through expo-router; the hook only stamps the link
  // so a concurrent warm resume doesn't replace that screen with Home.
  it('stamps the link and starts no recording', async () => {
    mountWithInitialUrl('openwhispr://keyboard-settings');

    await waitFor(() => expect(mockMarkKeyboardSettingsLink).toHaveBeenCalled());
    expect(storage.startNativeRecording).not.toHaveBeenCalled();
    expect(storage.setKeyboardStatus).not.toHaveBeenCalled();
    expect(mockHandoffStoreState.setActive).not.toHaveBeenCalled();
    expect(mockMarkRecoveryDeepLink).not.toHaveBeenCalled();
  });
});

describe('useKeyboardHandoff — orphaned keyboard transcript', () => {
  it('persists recovered history with the keyboard request context', async () => {
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() => expect(mockAddTranscript).toHaveBeenCalled());
    expect(mockAddTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'clean transcript',
        originalText: 'raw transcript',
        provider: 'cloud',
        requestContext: 'keyboard',
      }),
    );
  });

  it('does not persist history when cancellation arrives during cleanup', async () => {
    const cleanup = deferred<string>();
    let cancelRequested = false;
    mockCleanupTranscript.mockReturnValueOnce(cleanup.promise);
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      if (key === 'keyboard_cancel_requested' && cancelRequested) return '1';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockCleanupTranscript).toHaveBeenCalled());

    cancelRequested = true;
    cleanup.resolve('clean transcript');
    await cleanup.promise;
    await waitFor(() =>
      expect(storage.removeItem).toHaveBeenCalledWith('keyboard_orphaned_raw_transcript'),
    );

    expect(mockAddTranscript).not.toHaveBeenCalled();
  });

  it('keeps a newer job orphan slot when an older orphan cleanup goes stale', async () => {
    const cleanup = deferred<string>();
    let newerJobStarted = false;
    mockCleanupTranscript.mockReturnValueOnce(cleanup.promise);
    storage.getItem.mockImplementation((key: string) => {
      const jobId = newerJobStarted ? '200-job' : '100-job';
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return jobId;
      if (key === 'keyboard_recording_job_id') return jobId;
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockCleanupTranscript).toHaveBeenCalled());

    newerJobStarted = true;
    cleanup.resolve('clean transcript');
    await cleanup.promise;
    await waitFor(() => expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('100-job'));

    expect(storage.removeItem).not.toHaveBeenCalledWith('keyboard_orphaned_raw_transcript');
    expect(storage.removeItem).not.toHaveBeenCalledWith('keyboard_orphaned_raw_transcript_job_id');
    expect(mockAddTranscript).not.toHaveBeenCalled();
  });

  it('uses the per-job route snapshot to clean a Cloud orphan', async () => {
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
    });
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });
    mockCleanupTranscript.mockResolvedValue('Cleaned transcript.');

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() => expect(mockCleanupTranscript).toHaveBeenCalled());
    expect(readKeyboardInferenceRoute).toHaveBeenCalledWith('100-job');
    await waitFor(() =>
      expect(mockAddTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Cleaned transcript.', cleanupWarning: undefined }),
      ),
    );
  });

  it('waits for sign-in state before cleaning a Cloud orphan at launch', async () => {
    mockAuthState.isInitialized = false;
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockHandoffStoreState.setCheckingInitialUrl).toHaveBeenCalled());
    await act(async () => undefined);
    expect(mockCleanupTranscript).not.toHaveBeenCalled();

    mockAuthState.isInitialized = true;
    act(() => mockAuthListeners.forEach((listener) => listener(mockAuthState)));
    await waitFor(() => expect(mockCleanupTranscript).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockAddTranscript).toHaveBeenCalledTimes(1));
  });

  it('drops a stale orphan once and clears its recovery keys', async () => {
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '200-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() =>
      expect(storage.removeItem).toHaveBeenCalledWith('keyboard_orphaned_raw_transcript_job_id'),
    );
    expect(mockCleanupTranscript).not.toHaveBeenCalled();
    expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('100-job');
  });
});

describe('useKeyboardHandoff — cancelled keyboard transcription', () => {
  it('does not persist a completion when cancellation is requested', async () => {
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_cancel_requested') return '1';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });
    mountWithInitialUrl('openwhispr://ignored');

    await act(async () => {
      await mockRecordingStoppedListener?.({
        fileUri: 'file://recording.m4a',
        fileName: 'recording.m4a',
        mimeType: 'audio/m4a',
        recordingFormat: 'm4a',
        jobId: '100-job',
        fileSizeBytes: 100,
        recordingDurationMs: 1000,
      });
    });

    expect(mockTranscribeAndCleanup).not.toHaveBeenCalled();
    expect(mockAddTranscript).not.toHaveBeenCalled();
  });
});

describe('provider upload recovery', () => {
  it('saves native raw text and original provider route before clearing durable recovery', async () => {
    const route = {
      provider: 'byok',
      inferenceRoute: {
        mode: 'providers',
        scope: 'dictation',
        providerId: 'groq',
        modelId: 'whisper-large-v3-turbo',
        endpoint: 'https://api.groq.com/openai/v1',
      },
      cleanupUnavailable: 'Cleanup unavailable',
    };
    (readKeyboardProviderResult as jest.Mock).mockReturnValueOnce({
      text: 'provider raw words',
      route,
    });
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id'
        ? 'recovered-job'
        : key === 'keyboard_upload_audio.recovered-job'
          ? 'file://saved.m4a'
          : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockAddTranscript).toHaveBeenCalled());
    expect(mockAddTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'recovered-job',
        originalText: 'provider raw words',
        provider: 'byok',
        inferenceRoute: route.inferenceRoute,
        audioUrl: 'file://saved.m4a',
      }),
    );
    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'provider raw words',
      expect.objectContaining({ requireProvider: true, cleanupUnavailable: 'Cleanup unavailable' }),
    );
    expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('recovered-job');
  });
  it('retains provider result metadata if durable history saving fails', async () => {
    (readKeyboardProviderResult as jest.Mock).mockReturnValueOnce({
      text: 'provider raw words',
      route: { provider: 'byok' },
    });
    mockAddTranscript.mockRejectedValueOnce(new Error('storage failed'));
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? 'recovered-job' : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() =>
      expect(storage.setKeyboardStatus).toHaveBeenCalledWith('error', 'storage failed'),
    );
    expect(clearKeyboardProviderRecovery).not.toHaveBeenCalled();
  });
  it('saves an interrupted upload as retryable using its original route', async () => {
    const route = {
      provider: 'byok',
      inferenceRoute: { mode: 'providers', scope: 'dictation', providerId: 'groq' },
    };
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValueOnce(route);
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id'
        ? 'interrupted-job'
        : key === 'keyboard_upload_audio.interrupted-job'
          ? 'file://original.m4a'
          : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockAddFailedTranscript).toHaveBeenCalled());
    expect(mockAddFailedTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'interrupted-job', audioUrl: 'file://original.m4a', ...route }),
    );
    expect(mockTranscribeAndCleanup).not.toHaveBeenCalled();
  });
});

it('discards interrupted provider data when keyboard cancellation rejects transcription', async () => {
  let cancelled = false;
  storage.getItem.mockImplementation((key: string) => {
    if (key === 'keyboard_recording_job_id') return '100-job';
    if (key === 'keyboard_cancel_requested' && cancelled) return '1';
    return null;
  });
  mockTranscribeAndCleanup.mockImplementationOnce(async () => {
    cancelled = true;
    throw new Error('The provider request was cancelled.');
  });
  mountWithInitialUrl('openwhispr://ignored');
  await act(async () => {
    await mockRecordingStoppedListener?.({
      fileUri: 'file://recording.m4a',
      fileName: 'recording.m4a',
      mimeType: 'audio/m4a',
      recordingFormat: 'm4a',
      jobId: '100-job',
      fileSizeBytes: 100,
      recordingDurationMs: 1000,
    });
  });
  expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
    expect.objectContaining({ requestContext: 'keyboard', purpose: 'dictation' }),
    expect.anything(),
  );
  expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  expect(mockAddTranscript).not.toHaveBeenCalled();
  expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('100-job');
});

describe('keyboard agent job', () => {
  it('keeps a provider instruction out of relaunch recovery and composes on its own route', async () => {
    const { generateForJob } = jest.requireMock('@/services/agent/AgentComposerService');
    const agentRoute = {
      mode: 'providers',
      scope: 'agent',
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      endpoint: 'https://api.openai.com/v1',
    };
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({ provider: 'byok', agentRoute });
    const agentJob = { jobId: '100-job', sessionId: 's', kind: 'compose' };
    (readKeyboardAgentJob as jest.Mock).mockImplementation((id: string) =>
      id === '100-job' ? agentJob : null,
    );
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribe.mockResolvedValue({ text: 'write an email to Bob', provider: 'byok' });
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.({
        fileUri: 'file://recording.m4a',
        fileName: 'recording.m4a',
        mimeType: 'audio/m4a',
        recordingFormat: 'm4a',
        jobId: '100-job',
        fileSizeBytes: 100,
        recordingDurationMs: 1000,
      });
    });
    expect(mockTranscribe).toHaveBeenCalledWith(expect.not.objectContaining({ jobId: '100-job' }));
    expect(mockTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({ requestContext: 'keyboard', purpose: 'dictation' }),
    );
    expect(generateForJob).toHaveBeenCalledWith(
      agentJob,
      'write an email to Bob',
      expect.objectContaining({ agentRoute }),
    );
    expect(mockAddTranscript).not.toHaveBeenCalled();
  });
});

const stopEvent = (jobId: string): RecordingStoppedEvent => ({
  fileUri: 'file://recording.m4a',
  fileName: 'recording.m4a',
  mimeType: 'audio/m4a',
  recordingFormat: 'm4a',
  jobId,
  fileSizeBytes: 100,
  recordingDurationMs: 1000,
});

describe('provider job lifecycle', () => {
  it('leaves a provider upload still running in this process to its own job', async () => {
    let finishRunningJob!: () => void;
    const runningJob = withActiveProviderJob(
      'running-job',
      () => new Promise<void>((resolve) => (finishRunningJob = resolve)),
    );
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({ provider: 'byok' });
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id'
        ? 'running-job'
        : key === 'keyboard_upload_audio.running-job'
          ? 'file://running.m4a'
          : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockHandoffStoreState.setCheckingInitialUrl).toHaveBeenCalled());
    await act(async () => undefined);
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
    expect(clearKeyboardProviderRecovery).not.toHaveBeenCalled();
    finishRunningJob();
    await runningJob;
  });

  it('clears recovery data for a transcript superseded by a newer job', async () => {
    let activeJobId = '100-job';
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? activeJobId : null,
    );
    mockTranscribeAndCleanup.mockImplementationOnce(async () => {
      activeJobId = '200-job';
      return {
        text: 'clean transcript',
        originalText: 'raw transcript',
        transcription: { text: 'raw transcript', duration: 1, provider: 'byok' },
      };
    });
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(mockAddTranscript).not.toHaveBeenCalled();
    expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('100-job');
  });

  it('finishes a delivered dictation even when history cannot be saved', async () => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribeAndCleanup.mockResolvedValueOnce({
      text: 'clean transcript',
      originalText: 'raw transcript',
      transcription: { text: 'raw transcript', duration: 1, provider: 'byok' },
    });
    mockAddTranscript.mockRejectedValueOnce(
      new Error('Transcript history is unavailable. Try again.'),
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(storage.setItem).toHaveBeenCalledWith('keyboard_pending_transcript', 'clean transcript');
    // A kept recovery entry would run cleanup again and insert the text a second time.
    expect(clearKeyboardProviderRecovery).toHaveBeenCalledWith('100-job');
    expect(storage.setKeyboardStatus).not.toHaveBeenCalledWith('error', expect.anything());
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  });

  it('keeps recovery when neither the keyboard nor history received the text', async () => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    storage.setItem.mockImplementation((key: string) => key !== 'keyboard_pending_transcript');
    mockAddTranscript.mockRejectedValueOnce(
      new Error('Transcript history is unavailable. Try again.'),
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(clearKeyboardProviderRecovery).not.toHaveBeenCalled();
  });

  it('returns to the previous app when the recording route cannot be set up', async () => {
    (snapshotKeyboardInferenceRoute as jest.Mock).mockImplementationOnce(() => {
      throw new Error('setup incomplete');
    });
    mountWithInitialUrl('openwhispr://keyboard-dictation?source=keyboard');
    await waitFor(() =>
      expect(storage.setKeyboardStatus).toHaveBeenCalledWith(
        'setup_required',
        'Complete provider setup in AI Models.',
      ),
    );
    expect(storage.returnToPreviousApp).toHaveBeenCalled();
    expect(snapshotKeyboardAgentRequest).toHaveBeenCalled();
    expect(storage.startNativeRecording).not.toHaveBeenCalled();
  });

  it('stops a warm-mic recording whose route cannot be set up', async () => {
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue(undefined);
    (snapshotKeyboardInferenceRoute as jest.Mock).mockImplementationOnce(() => {
      throw new Error('setup incomplete');
    });
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '300-job' : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await waitFor(() => expect(mockBackgroundStartedListener).toBeDefined());
    act(() => mockBackgroundStartedListener?.());
    expect(snapshotKeyboardAgentRequest).toHaveBeenCalledWith('300-job');
    expect(storage.stopNativeRecording).toHaveBeenCalled();
  });

  it.each([
    'CREDENTIAL_MISSING',
    'INVALID_CREDENTIAL',
    'PROVIDER_HTTPS_REQUIRED',
    'PROVIDER_CERTIFICATE_UNTRUSTED',
    'PROVIDER_INVALID_RECOVERY_ROUTE',
    'MODEL_REQUIRED',
  ])('asks for setup in the app instead of a retry for %s', async (code) => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribeAndCleanup.mockRejectedValueOnce(
      Object.assign(new Error('Fix your provider in AI Models.'), { code, retryable: false }),
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(storage.setKeyboardStatus).toHaveBeenLastCalledWith(
      'setup_required',
      expect.any(String),
    );
    expect(mockAddFailedTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ id: '100-job' }),
    );
  });

  it('keeps Try again for a provider outage', async () => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribeAndCleanup.mockRejectedValueOnce(
      Object.assign(new Error('Provider is temporarily unavailable.'), {
        code: 'PROVIDER_UNAVAILABLE',
        retryable: true,
      }),
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(storage.setKeyboardStatus).toHaveBeenLastCalledWith('error', expect.any(String));
  });

  it('asks for setup when a stopped recording has no route', async () => {
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue(undefined);
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(storage.setKeyboardStatus).toHaveBeenLastCalledWith(
      'setup_required',
      'This recording could not be routed. Check AI Models, then record again.',
    );
  });

  it('refuses an agent command with no agent provider before transcribing it', async () => {
    const { generateForJob } = jest.requireMock('@/services/agent/AgentComposerService');
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'byok',
      agentUnavailable: 'The voice assistant is unavailable. Your raw transcript is saved.',
    });
    const agentJob = { jobId: '100-job', sessionId: 's', kind: 'compose' };
    (readKeyboardAgentJob as jest.Mock).mockImplementation((id: string) =>
      id === '100-job' ? agentJob : null,
    );
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });
    expect(mockTranscribe).not.toHaveBeenCalled();
    expect(generateForJob).not.toHaveBeenCalled();
    expect(storage.setKeyboardStatus).toHaveBeenCalledWith('agent_error', 'agent_setup_required');
  });
});

describe('useKeyboardHandoff — return to the host app', () => {
  it('returns to the host after starting a recording and records the outcome', async () => {
    storage.returnToPreviousApp.mockResolvedValue({ status: 'failed', hostName: 'Slack' });
    mountWithInitialUrl('openwhispr://keyboard-dictation?source=keyboard');

    await waitFor(() =>
      expect(mockHandoffStoreState.setReturnState).toHaveBeenCalledWith('manual', 'Slack'),
    );
    expect(storage.startNativeRecording).toHaveBeenCalled();
    expect(storage.returnToPreviousApp).toHaveBeenCalledTimes(1);
  });

  it('shows the swipe screen when there is no host to return to', async () => {
    storage.returnToPreviousApp.mockResolvedValue({ status: 'no_target' });
    mountWithInitialUrl('openwhispr://keyboard-dictation?source=keyboard');

    await waitFor(() =>
      expect(mockHandoffStoreState.setReturnState).toHaveBeenCalledWith('manual', null),
    );
  });

  // The keyboard inside OpenWhispr records in place; there is nowhere to return to.
  it('never returns when the keyboard is hosted by OpenWhispr itself', async () => {
    mountWithInitialUrl(
      'openwhispr://keyboard-dictation?source=keyboard&hostBundle=com.gizmolabs.openwhispr',
    );

    await waitFor(() => expect(storage.startNativeRecording).toHaveBeenCalled());
    expect(storage.returnToPreviousApp).not.toHaveBeenCalled();
  });
});

describe('useKeyboardHandoff — hotkey readiness', () => {
  // The hotkey's cold start waits for this key before it records, so it must
  // only appear once both recording listeners exist.
  it('marks JS ready only after the recording listeners are subscribed', () => {
    mockBackgroundStartedListener = undefined;
    let listenersAtReady: [boolean, boolean] | undefined;
    // The native side stamps the process id, so a stamp left by a dead process
    // never makes a fresh launch look ready.
    storage.markHotkeyJsReady.mockImplementation(() => {
      listenersAtReady = [!!mockRecordingStoppedListener, !!mockBackgroundStartedListener];
    });

    mountWithInitialUrl('');

    expect(storage.markHotkeyJsReady).toHaveBeenCalledTimes(1);
    expect(listenersAtReady).toEqual([true, true]);
  });

  it('clears the ready key on unmount', () => {
    const { unmount } = mountWithInitialUrl('');
    unmount();
    expect(storage.removeItem).toHaveBeenCalledWith('hotkey_js_ready_at_ms');
  });
});

describe('useKeyboardHandoff — dictation fact', () => {
  const recordDictation = jest.mocked(recordDictationCompleted);

  async function finishJob(jobId = '100-job') {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? jobId : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      mockBackgroundStartedListener?.();
      await mockRecordingStoppedListener?.(stopEvent(jobId));
    });
  }

  it('reports a delivered keyboard dictation by its words as heard and its job', async () => {
    mockTranscribeAndCleanup.mockResolvedValueOnce({
      text: 'Raw transcript, cleaned and much longer than it was spoken.',
      originalText: 'raw transcript',
      transcription: { text: 'raw transcript', duration: 1, provider: 'byok' },
    });
    await finishJob();

    expect(recordDictation).toHaveBeenCalledTimes(1);
    expect(recordDictation).toHaveBeenCalledWith({
      context: expect.any(Object),
      captureId: '100-job',
      words: 2,
      provider: 'byok',
      source: 'keyboard',
      retranscribe: false,
    });
  });

  it('reports nothing the keyboard never received', async () => {
    storage.setItem.mockImplementation((key: string) => key !== 'keyboard_pending_transcript');
    await finishJob();

    expect(recordDictation).not.toHaveBeenCalled();
  });

  it('reports nothing for a job a newer recording superseded', async () => {
    let activeJobId = '100-job';
    mockTranscribeAndCleanup.mockImplementationOnce(async () => {
      activeJobId = '200-job';
      return {
        text: 'clean transcript',
        originalText: 'raw transcript',
        transcription: { text: 'raw transcript', duration: 1, provider: 'cloud' },
      };
    });
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? activeJobId : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });

    expect(recordDictation).not.toHaveBeenCalled();
  });

  it('reports nothing for a spoken instruction to the voice agent', async () => {
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'byok',
      agentRoute: { mode: 'providers', scope: 'agent', providerId: 'openai', modelId: 'm' },
    });
    (readKeyboardAgentJob as jest.Mock).mockImplementation((id: string) =>
      id === '100-job' ? { jobId: '100-job', sessionId: 's', kind: 'compose' } : null,
    );
    mockTranscribe.mockResolvedValue({ text: 'write an email to Bob', provider: 'byok' });
    await finishJob();

    expect(recordDictation).not.toHaveBeenCalled();
  });
});

describe('keyboard capture identity through the real product-event queue', () => {
  async function startKeyboardRecording(kind: 'handoff' | 'native'): Promise<string> {
    const items = new Map<string, string>();
    storage.getItem.mockImplementation((key: string) => items.get(key) ?? null);
    storage.setItem.mockImplementation((key: string, value: string) => {
      items.set(key, value);
      return true;
    });
    storage.removeItem.mockImplementation((key: string) => items.delete(key));
    if (kind === 'handoff') {
      mountWithInitialUrl('openwhispr://keyboard-dictation');
      await waitFor(() => expect(storage.startNativeRecording).toHaveBeenCalled());
    } else {
      items.set('keyboard_recording_job_id', '100-job');
      mountWithInitialUrl('openwhispr://ignored');
      await act(async () => {
        mockBackgroundStartedListener?.();
      });
    }
    return items.get('keyboard_recording_job_id')!;
  }

  it.each(['handoff', 'native'] as const)(
    'does not count an anonymous %s recording that finishes after signup',
    async (kind): Promise<void> => {
      await mockProductEvents.signInAs({
        userId: 'anonymous',
        isAnonymous: true,
        cookie: 'anonymous-cookie',
      });
      const jobId = await startKeyboardRecording(kind);
      const transcription = deferred<{
        text: string;
        originalText: string;
        transcription: { text: string; duration: number; provider: string };
      }>();
      mockTranscribeAndCleanup.mockReturnValueOnce(transcription.promise);
      let stopped!: Promise<void>;
      await act(async () => {
        stopped = mockRecordingStoppedListener!(stopEvent(jobId));
      });
      await mockProductEvents.signInAs(NEXT_ACCOUNT);
      await act(async () => {
        transcription.resolve({
          text: 'Delivered.',
          originalText: 'spoken before signup',
          transcription: { text: 'spoken before signup', duration: 1, provider: 'cloud' },
        });
        await stopped;
      });
      await mockProductEvents.settle();

      expect(storage.getItem('keyboard_pending_transcript')).toBe('Delivered.');
      expect(mockProductEvents.dictations()).toEqual([]);
      expect(mockProductEvents.countedWords()).toEqual({});
    },
  );

  it.each(['handoff', 'native'] as const)(
    'keeps the original %s account through a switch before the recording stops',
    async (kind): Promise<void> => {
      const jobId = await startKeyboardRecording(kind);
      await mockProductEvents.signInAs(NEXT_ACCOUNT);
      await act(async () => {
        await mockRecordingStoppedListener!(stopEvent(jobId));
      });
      await mockProductEvents.settle();

      expect(storage.getItem('keyboard_pending_transcript')).toBe('clean transcript');
      expect(mockProductEvents.dictations()).toEqual([]);
      expect(mockProductEvents.queuedDictations()).toEqual([
        expect.objectContaining({ owner_user_id: 'capture-account' }),
      ]);
      expect(mockProductEvents.countedWords()).toEqual({ 'capture-account': 2 });
      await mockProductEvents.signInAs(CAPTURE_ACCOUNT);
      await mockProductEvents.settle();
      expect(mockProductEvents.dictations()).toEqual([
        {
          owner: 'capture-account',
          cookie: 'capture-cookie',
          properties: expect.objectContaining({ source: 'keyboard', word_count: 2 }),
        },
      ]);
    },
  );

  it('delivers a native job without inventing an owner when its start was not observed', async (): Promise<void> => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener!(stopEvent('100-job'));
    });
    await mockProductEvents.settle();

    expect(storage.setItem).toHaveBeenCalledWith('keyboard_pending_transcript', 'clean transcript');
    expect(mockProductEvents.dictations()).toEqual([]);
  });
});

describe('keyboard translation', () => {
  const markTiming = (AppGroupStorage as unknown as { markKeyboardTiming: jest.Mock })
    .markKeyboardTiming;

  afterEach(() => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockReset().mockReturnValue(null);
  });

  it('passes the job snapshot as the target and records what was translated', async () => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockImplementation((jobId: string) =>
      jobId === '100-job' ? 'es' : null,
    );
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribeAndCleanup.mockImplementationOnce(
      async (
        _request: unknown,
        lifecycle: { onStage: (stage: string, details?: { fusedCleanup?: boolean }) => void },
      ) => {
        lifecycle.onStage('transcribing', { fusedCleanup: false });
        lifecycle.onStage('cleaning', { fusedCleanup: false });
        markTiming.mockClear();
        storage.setKeyboardStatus.mockClear();
        lifecycle.onStage('translating');
        return {
          text: 'Hola.',
          originalText: 'hello',
          translatedTo: 'es',
          transcription: { text: 'Hola.', duration: 1, provider: 'cloud', translatedTo: 'es' },
        };
      },
    );

    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });

    expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ translationTarget: 'es' }),
      expect.anything(),
    );
    // Translating keeps the keyboard's cleaning state and leaves cleanup's timing alone.
    expect(storage.setKeyboardStatus).toHaveBeenCalledWith('cleaning', null);
    expect(markTiming).toHaveBeenCalledWith('translate_start');
    expect(markTiming).not.toHaveBeenCalledWith('cleanup_start');
    expect(mockAddTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hola.', originalText: 'hello', translatedTo: 'es' }),
    );
  });

  it('sends no target when the snapshot is Off', async () => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockReturnValue(null);
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );

    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });

    const [request] = mockTranscribeAndCleanup.mock.calls[0] as [Record<string, unknown>];
    expect(request.translationTarget).toBeUndefined();
  });

  it('keeps the target on a failed row so a retry translates it', async () => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockReturnValue('es');
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockTranscribeAndCleanup.mockRejectedValueOnce(new Error('offline'));

    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.(stopEvent('100-job'));
    });

    expect(mockAddFailedTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ translationTarget: 'es' }),
    );
  });

  it('translates a recovered orphan transcript with its job snapshot', async () => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockImplementation((jobId: string) =>
      jobId === '100-job' ? 'es' : null,
    );
    (translateTranscript as jest.Mock).mockResolvedValueOnce({ text: 'Hola.', translated: true });
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
    });
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() =>
      expect(mockAddTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'Hola.',
          originalText: 'raw transcript',
          translatedTo: 'es',
        }),
      ),
    );
    expect(translateTranscript).toHaveBeenCalledWith(
      'clean transcript',
      expect.objectContaining({
        target: 'es',
        inferenceRoute: { mode: 'openwhispr', scope: 'cleanup' },
      }),
    );
  });

  it('translates an orphan the server already cleaned without cleaning it again', async () => {
    (readKeyboardTranslationSnapshot as jest.Mock).mockImplementation((jobId: string) =>
      jobId === '100-job' ? 'es' : null,
    );
    (translateTranscript as jest.Mock).mockResolvedValueOnce({ text: 'Hola.', translated: true });
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
    });
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'Server cleaned text.';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_orphaned_transcript_cleaned_job_id') return '100-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() =>
      expect(mockAddTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Hola.', translatedTo: 'es' }),
      ),
    );
    expect(mockCleanupTranscript).not.toHaveBeenCalled();
    expect(translateTranscript).toHaveBeenCalledWith(
      'Server cleaned text.',
      expect.objectContaining({ target: 'es' }),
    );
    expect(storage.removeItem).toHaveBeenCalledWith('keyboard_orphaned_transcript_cleaned_job_id');
  });

  it('still cleans an orphan whose cleaned mark belongs to another job', async () => {
    (readKeyboardInferenceRoute as jest.Mock).mockReturnValue({
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
    });
    storage.getItem.mockImplementation((key: string) => {
      if (key === 'keyboard_orphaned_raw_transcript') return 'raw transcript';
      if (key === 'keyboard_orphaned_raw_transcript_job_id') return '100-job';
      if (key === 'keyboard_orphaned_transcript_cleaned_job_id') return '99-job';
      if (key === 'keyboard_recording_job_id') return '100-job';
      return null;
    });

    mountWithInitialUrl('openwhispr://ignored');

    await waitFor(() =>
      expect(mockAddTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'clean transcript' }),
      ),
    );
    expect(mockCleanupTranscript).toHaveBeenCalled();
  });

  it('prefers VAD durationMs over recordingDurationMs for spokenDurationMs and falls back when VAD is null', async () => {
    storage.getItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id' ? '100-job' : null,
    );
    mockAnalyzeSpeechActivity.mockResolvedValueOnce({
      noSpeechLikely: false,
      durationMs: 2840.6,
    });

    mountWithInitialUrl('openwhispr://ignored');
    await act(async () => {
      await mockRecordingStoppedListener?.({ ...stopEvent('100-job'), recordingDurationMs: 3500 });
    });

    expect(mockAddTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ spokenDurationMs: 2841 }),
    );

    mockAnalyzeSpeechActivity.mockResolvedValueOnce(null);
    mockTranscribeAndCleanup.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await mockRecordingStoppedListener?.({ ...stopEvent('100-job'), recordingDurationMs: 3500 });
    });

    expect(mockAddFailedTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ spokenDurationMs: 3500 }),
    );
  });
});
