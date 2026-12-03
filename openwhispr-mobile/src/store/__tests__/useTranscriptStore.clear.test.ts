const mockListPendingProviderRecoveryJobs = jest.fn((): unknown[] => []);
const mockClearKeyboardProviderRecovery = jest.fn();
jest.mock('@/lib/keyboardInferenceRoute', () => ({
  listPendingProviderRecoveryJobs: mockListPendingProviderRecoveryJobs,
  clearKeyboardProviderRecovery: mockClearKeyboardProviderRecovery,
}));
const mockAppGroupGetItem = jest.fn((_key: string): string | null => null);
const mockAppGroupRemoveItem = jest.fn();
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getItem: mockAppGroupGetItem, removeItem: mockAppGroupRemoveItem },
  APP_GROUP_KEYS: {
    KEYBOARD_RECORDING_JOB_ID: 'keyboard_recording_job_id',
    KEYBOARD_RECORDING_ACTIVE: 'keyboard_recording_active',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT: 'keyboard_orphaned_raw_transcript',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID: 'keyboard_orphaned_raw_transcript_job_id',
    KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID: 'keyboard_orphaned_transcript_cleaned_job_id',
  },
}));
jest.mock('@/lib/keyboardDirectOutbox', () => ({
  clearKeyboardDirectOutbox: jest.fn(async () => undefined),
}));
const mockGetTranscripts = jest.fn();
const mockSaveTranscripts = jest.fn();
const mockClearTranscripts = jest.fn();
jest.mock('@/services/storage/StorageService', () => ({
  StorageService: {
    getTranscripts: mockGetTranscripts,
    saveTranscripts: mockSaveTranscripts,
    clearTranscripts: mockClearTranscripts,
  },
}));
const mockDeleteManagedTranscriptAudio = jest.fn();
jest.mock('@/lib/transcriptAudio', () => ({
  __esModule: true,
  retainTranscriptAudio: jest.fn(),
  transcriptAudioExists: jest.fn(),
  deleteManagedTranscriptAudio: mockDeleteManagedTranscriptAudio,
  garbageCollectTranscriptAudio: jest.fn(),
  isManagedTranscriptAudioUri: (uri?: string) => !!uri?.startsWith('file://docs/transcript-audio/'),
  isWavAudioFile: jest.fn(),
  RETAINED_AUDIO_MAX_AGE_MS: 2 * 24 * 60 * 60 * 1000,
}));
jest.mock('@/lib/transcribeAndCleanup', () => ({ transcribeAndCleanup: jest.fn() }));
jest.mock('@/lib/transcriptionLanguage', () => ({ getPreferredTranscriptionLanguage: () => 'en' }));
jest.mock('@/lib/keyboardTranslationSync', () => ({ readKeyboardTranslationSnapshot: () => null }));
jest.mock('@/lib/inferenceRouting', () => ({
  snapshotTextInference: jest.fn(),
  snapshotTranscriptionJob: jest.fn(),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: null }) },
}));
jest.mock('@/lib/appsflyer', () => ({ logTranscriptionCompleted: jest.fn() }));
jest.mock('../../../modules/audio-tools/src', () => ({
  AudioTools: { isAvailable: jest.fn(() => true), transcodeToWav: jest.fn(), cleanup: jest.fn() },
}));

import type { Transcript } from '@/types';
import { withActiveProviderJob } from '@/lib/providerJobActivity';

const { useTranscriptStore } =
  require('../useTranscriptStore') as typeof import('../useTranscriptStore');

const row = (id: string, overrides: Partial<Transcript> = {}): Transcript => ({
  id,
  text: `previous user's dictation ${id}`,
  createdAt: 100,
  updatedAt: 100,
  provider: 'cloud',
  status: 'completed',
  retryCount: 0,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockListPendingProviderRecoveryJobs.mockReturnValue([]);
  mockAppGroupGetItem.mockReturnValue(null);
  mockGetTranscripts.mockResolvedValue([]);
  mockSaveTranscripts.mockResolvedValue(undefined);
  mockClearTranscripts.mockResolvedValue(undefined);
  mockDeleteManagedTranscriptAudio.mockResolvedValue(undefined);
  useTranscriptStore.setState({
    transcripts: [],
    currentTranscript: null,
    isLoading: false,
    isLoaded: false,
    error: null,
  });
});

describe('useTranscriptStore.clearTranscripts', () => {
  it('erases a history that was never loaded without ever showing its rows', async () => {
    mockGetTranscripts.mockResolvedValue([
      row('a'),
      row('b', { status: 'failed', audioUrl: 'file://docs/transcript-audio/b.m4a' }),
    ]);
    const seen: number[] = [];
    const unsubscribe = useTranscriptStore.subscribe((state) => {
      seen.push(state.transcripts.length);
    });

    await useTranscriptStore.getState().clearTranscripts();
    unsubscribe();

    expect(seen.every((count) => count === 0)).toBe(true);
    expect(mockClearTranscripts).toHaveBeenCalledTimes(1);
    expect(mockDeleteManagedTranscriptAudio).toHaveBeenCalledWith(
      'file://docs/transcript-audio/b.m4a',
    );
    const state = useTranscriptStore.getState();
    expect(state.transcripts).toEqual([]);
    expect(state.isLoaded).toBe(true);
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('empties a loaded history and the open transcript', async () => {
    const loaded = row('a');
    useTranscriptStore.setState({
      transcripts: [loaded],
      currentTranscript: loaded,
      isLoaded: true,
    });
    mockGetTranscripts.mockResolvedValue([loaded]);

    await useTranscriptStore.getState().clearTranscripts();

    expect(useTranscriptStore.getState().transcripts).toEqual([]);
    expect(useTranscriptStore.getState().currentTranscript).toBeNull();
    expect(mockClearTranscripts).toHaveBeenCalledTimes(1);
  });

  it('drops interrupted provider jobs, leaving running and keyboard-owned ones', async () => {
    mockAppGroupGetItem.mockImplementation((key: string) =>
      key === 'keyboard_recording_job_id'
        ? 'keyboard-job'
        : key === 'keyboard_recording_active'
          ? '1'
          : null,
    );
    mockListPendingProviderRecoveryJobs.mockReturnValue([
      { jobId: 'interrupted', audioUri: 'file://docs/transcript-audio/interrupted.wav' },
      { jobId: 'keyboard-job', audioUri: 'file://docs/transcript-audio/keyboard.wav' },
      { jobId: 'running', audioUri: 'file://docs/transcript-audio/running.wav' },
    ]);

    let release!: () => void;
    const running = withActiveProviderJob(
      'running',
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await useTranscriptStore.getState().clearTranscripts();
    release();
    await running;

    expect(mockClearKeyboardProviderRecovery.mock.calls).toEqual([['interrupted']]);
    expect(mockDeleteManagedTranscriptAudio).toHaveBeenCalledWith(
      'file://docs/transcript-audio/interrupted.wav',
    );
    expect(mockDeleteManagedTranscriptAudio).not.toHaveBeenCalledWith(
      'file://docs/transcript-audio/keyboard.wav',
    );
    expect(mockDeleteManagedTranscriptAudio).not.toHaveBeenCalledWith(
      'file://docs/transcript-audio/running.wav',
    );
  });

  it('still empties the history when stored rows cannot be read', async () => {
    useTranscriptStore.setState({ transcripts: [row('a')], isLoaded: true });
    mockGetTranscripts.mockRejectedValue(new Error('corrupt JSON'));

    await useTranscriptStore.getState().clearTranscripts();

    expect(mockClearTranscripts).toHaveBeenCalledTimes(1);
    expect(useTranscriptStore.getState().transcripts).toEqual([]);
  });
});
