import { androidMeetingLifecycle } from '../meetingLifecycle';

let mockUser: { id: string; isAnonymous: boolean } | null = null;
let mockKeyRoute: Record<string, string> | null = null;
let mockOnDevice = false;
const mockTranscribe = jest.fn();
let mockSegments: { text: string; startMs: number; endMs: number; speakerLabel: string | null }[] =
  [];
jest.mock('@/android/shared/data', () => ({
  notesRepository: {
    getTranscriptionStatus: () => 'transcribing',
    getSegments: () => mockSegments,
    getSpeakers: () => [{ speakerLabel: 'speaker_1' }, { speakerLabel: 'speaker_2' }],
    getNoteById: () => ({ id: 7 }),
  },
}));
const mockSaveLiveSpeakers = jest.fn();
const mockRunSpeakerPass = jest.fn(async () => 'skipped');
jest.mock('../liveSpeakers/session', () => ({
  saveLiveSpeakers: (...args: unknown[]) => mockSaveLiveSpeakers(...args),
  runSpeakerPass: (...args: unknown[]) => mockRunSpeakerPass(...(args as [])),
}));
jest.mock('../liveSpeakers/whenSaved', () => jest.requireActual('../liveSpeakers/whenSaved'));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
jest.mock('@/android/shared/lib/notes/meetingTranscriptionId', () => ({
  getMeetingTranscriptionId: () => 'tid',
}));
jest.mock('@/android/shared/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: () => 'en',
}));
jest.mock('../localMeetingContext', () => ({ createLocalMeetingContext: jest.fn() }));
jest.mock('../cloudMeetingContext', () => ({
  createCloudMeetingContext: () => ({
    checkpoint: jest.fn(),
    dispose: jest.fn(),
    ownsSavedNote: () => true,
    recoverInterruptedNoteWhenOwnerReturns: jest.fn(),
  }),
}));
jest.mock('../meetingRouting', () => ({ meetingOnDevice: () => mockOnDevice }));
jest.mock('../meetingModels', () => ({ setMeetingDebugRun: jest.fn() }));
jest.mock('@/android/lib/debugLog', () => ({
  dlog: { info: jest.fn(), failure: jest.fn() },
  newRunId: () => 'm1',
  startTimer: () => () => 0,
}));
jest.mock('../providers/liveMeeting', () => ({
  meetingKey: () => mockKeyRoute,
  meetingKeyFileRoute: async () => mockKeyRoute,
}));
jest.mock('@/android/transcription/TranscriptionService', () => ({
  TranscriptionService: { transcribe: (...args: unknown[]) => mockTranscribe(...args) },
}));

const note = { id: 7, sourceFile: 'file:///m.wav', isPrivate: 0 } as never;
function store() {
  const { linesSaved } = jest.requireActual('../liveSpeakers/whenSaved');
  return {
    transitionStatus: jest.fn(),
    // The Android store's status change to done runs the work waiting on the saved lines.
    finalizeCloudMeeting: jest.fn(async () => linesSaved(7)),
    runMeetingPipeline: jest.fn(async () => undefined),
  };
}

beforeEach(() => {
  mockTranscribe.mockReset().mockResolvedValue({ text: 'hello', duration: 3 });
  mockSegments = [];
  mockSaveLiveSpeakers.mockReset();
  mockRunSpeakerPass.mockClear();
  mockUser = null;
  mockKeyRoute = null;
  mockOnDevice = false;
});

it('retries a key meeting through its key while signed out, spending no Cloud words', async () => {
  mockKeyRoute = { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' };
  const get = store();
  await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
  expect(mockTranscribe).toHaveBeenCalledWith(
    expect.objectContaining({ provider: 'byok', inferenceRoute: mockKeyRoute }),
  );
  expect(get.finalizeCloudMeeting).toHaveBeenCalled();
});

it('retries a key meeting through its key when signed in too', async () => {
  mockUser = { id: 'owner', isAnonymous: false };
  mockKeyRoute = { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-transcribe' };
  const get = store();
  await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
  expect(mockTranscribe.mock.calls[0][0].provider).toBe('byok');
});

it('still asks a signed-out user without a key to sign in for Cloud', async () => {
  const get = store();
  await expect(
    androidMeetingLifecycle.retryTranscription!(note, () => get as never),
  ).rejects.toThrow('Sign in to retry this meeting with Cloud.');
  expect(mockTranscribe).not.toHaveBeenCalled();
});

it('uses OpenWhispr Cloud for an account without a key', async () => {
  mockUser = { id: 'owner', isAnonymous: false };
  const get = store();
  await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
  expect(mockTranscribe.mock.calls[0][0]).toMatchObject({ provider: 'cloud' });
  expect(mockTranscribe.mock.calls[0][0].inferenceRoute).toBeUndefined();
});

it('keeps an On device meeting on the phone, key or not', async () => {
  mockOnDevice = true;
  mockKeyRoute = { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' };
  const get = store();
  await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
  expect(get.runMeetingPipeline).toHaveBeenCalled();
  expect(mockTranscribe).not.toHaveBeenCalled();
});

describe('speakers after Try again (A73 M18: a Deepgram retry saved one Unknown speaker block)', () => {
  it('keeps the saved speakers on the provider’s turns', async () => {
    mockKeyRoute = { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' };
    mockSegments = [
      { text: 'What does it cost?', startMs: 0, endMs: 2000, speakerLabel: 'speaker_2' },
      { text: 'Twelve a month.', startMs: 2500, endMs: 4000, speakerLabel: 'speaker_3' },
    ];
    mockTranscribe.mockResolvedValue({
      text: 'What does it cost? Twelve a month.',
      duration: 4,
      turns: [
        { text: 'What does it cost?', startMs: 0, endMs: 2000, speaker: '0' },
        { text: 'Twelve a month.', startMs: 2500, endMs: 4000, speaker: '1' },
      ],
    });
    const get = store();
    await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
    expect(mockTranscribe.mock.calls[0][0]).toMatchObject({ purpose: 'meeting' });
    const [, utterances, seconds] = get.finalizeCloudMeeting.mock.calls[0] as unknown as [
      number,
      { text: string }[],
      number,
    ];
    expect(utterances.map((utterance) => utterance.text)).toEqual([
      'What does it cost?',
      'Twelve a month.',
    ]);
    expect(seconds).toBe(4);
    const [noteId, savedUtterances, , result] = mockSaveLiveSpeakers.mock.calls[0];
    expect(noteId).toBe(7);
    expect(savedUtterances).toBe(utterances);
    expect(Object.values(result.labels)).toEqual(['speaker_2', 'speaker_3']);
    expect(mockRunSpeakerPass).toHaveBeenCalledWith(
      expect.objectContaining({ noteId: 7, utterances }),
      expect.objectContaining({ isCurrent: expect.any(Function) }),
    );
  });

  it('keeps the saved speakers on a Cloud retry’s text and leaves the rest to the speaker pass', async () => {
    mockUser = { id: 'owner', isAnonymous: false };
    mockSegments = [{ text: 'Hello there.', startMs: 0, endMs: 1000, speakerLabel: 'speaker_1' }];
    mockTranscribe.mockResolvedValue({ text: 'Hello there. We lost you.', duration: 0 });
    const get = store();
    await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
    const result = mockSaveLiveSpeakers.mock.calls[0][3];
    expect(Object.values(result.labels)).toEqual(['speaker_1']);
    expect(result.providerLabelled).toBe(false);
    expect(mockRunSpeakerPass).toHaveBeenCalled();
  });

  it('runs no speaker pass when nothing was saved before (Keep only the audio)', async () => {
    mockUser = { id: 'owner', isAnonymous: false };
    const get = store();
    await androidMeetingLifecycle.retryTranscription!(note, () => get as never);
    expect((get.finalizeCloudMeeting.mock.calls[0] as unknown[])[1]).toHaveLength(1);
    expect(mockRunSpeakerPass).not.toHaveBeenCalled();
  });

  it('saves no speakers when the retry fails', async () => {
    mockUser = { id: 'owner', isAnonymous: false };
    mockTranscribe.mockRejectedValue(new Error('offline'));
    const get = store();
    await expect(
      androidMeetingLifecycle.retryTranscription!(note, () => get as never),
    ).rejects.toThrow('offline');
    expect(mockSaveLiveSpeakers).not.toHaveBeenCalled();
    expect(mockRunSpeakerPass).not.toHaveBeenCalled();
  });
});
