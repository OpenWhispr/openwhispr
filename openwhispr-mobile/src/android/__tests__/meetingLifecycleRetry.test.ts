import { androidMeetingLifecycle } from '../meetingLifecycle';

let mockUser: { id: string; isAnonymous: boolean } | null = null;
let mockKeyRoute: Record<string, string> | null = null;
let mockOnDevice = false;
const mockTranscribe = jest.fn();
jest.mock('@/android/shared/data', () => ({
  notesRepository: { getTranscriptionStatus: () => 'transcribing' },
}));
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
  return {
    transitionStatus: jest.fn(),
    finalizeCloudMeeting: jest.fn(async () => undefined),
    runMeetingPipeline: jest.fn(async () => undefined),
  };
}

beforeEach(() => {
  mockTranscribe.mockReset().mockResolvedValue({ text: 'hello', duration: 3 });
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
