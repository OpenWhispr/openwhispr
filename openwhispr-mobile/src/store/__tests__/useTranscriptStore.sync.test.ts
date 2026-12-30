jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getItem: jest.fn(() => null), setItem: jest.fn(), removeItem: jest.fn() },
  APP_GROUP_KEYS: {
    KEYBOARD_RECORDING_JOB_ID: 'keyboard_recording_job_id',
    KEYBOARD_RECORDING_ACTIVE: 'keyboard_recording_active',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT: 'keyboard_orphaned_raw_transcript',
    KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID: 'keyboard_orphaned_raw_transcript_job_id',
    KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID: 'keyboard_orphaned_transcript_cleaned_job_id',
  },
}));
jest.mock('../../../modules/audio-tools/src', () => ({
  AudioTools: { isAvailable: () => false, cleanup: jest.fn(async () => undefined) },
}));
jest.mock('@/lib/keyboardInferenceRoute', () => ({
  listPendingProviderRecoveryJobs: () => [],
  clearKeyboardProviderRecovery: jest.fn(),
}));
jest.mock('@/lib/keyboardDirectOutbox', () => ({
  clearKeyboardDirectOutbox: jest.fn(async () => undefined),
}));
jest.mock('@/lib/providerJobActivity', () => ({ isProviderJobActive: () => false }));
jest.mock('@/lib/transcribeAndCleanup', () => ({ transcribeAndCleanup: jest.fn() }));
jest.mock('@/lib/transcriptionLanguage', () => ({ getPreferredTranscriptionLanguage: () => 'en' }));
jest.mock('@/lib/transcriptAudio', () => ({
  deleteManagedTranscriptAudio: jest.fn(async () => undefined),
  garbageCollectTranscriptAudio: jest.fn(async () => undefined),
  isManagedTranscriptAudioUri: () => false,
  isWavAudioFile: () => false,
  retainTranscriptAudio: jest.fn(async (uri: string) => uri),
  RETAINED_AUDIO_MAX_AGE_MS: 86_400_000,
  transcriptAudioExists: jest.fn(async () => false),
}));
jest.mock('@/lib/appsflyer', () => ({ logTranscriptionCompleted: jest.fn() }));
jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: { getState: () => ({ isActive: false }) },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

const mockRequestSync = jest.fn();
jest.mock('@/sync/syncEngine', () => ({
  requestSync: (...args: unknown[]) => mockRequestSync(...args),
}));
const mockQueueTranscriptionDelete = jest.fn();
const mockQueueTranscriptionDeletes = jest.fn((cloudIds: string[]) => {
  for (const id of cloudIds) mockQueueTranscriptionDelete(id);
});
let mockPendingDeletes: Array<{ cloudId: string; attempts: number }> = [];
jest.mock('@/sync/transcriptionDeleteQueue', () => ({
  queueTranscriptionDelete: (...args: unknown[]) => mockQueueTranscriptionDelete(...args),
  queueTranscriptionDeletes: (cloudIds: string[]) => mockQueueTranscriptionDeletes(cloudIds),
  getPendingTranscriptionDeletes: () => mockPendingDeletes,
}));

let mockPersistedTranscripts: unknown[] = [];
jest.mock('@/services/storage/StorageService', () => ({
  StorageService: {
    getTranscripts: jest.fn(async () => mockPersistedTranscripts),
    saveTranscripts: jest.fn(async (rows: unknown[]) => {
      mockPersistedTranscripts = rows;
    }),
    clearTranscripts: jest.fn(async () => {
      mockPersistedTranscripts = [];
    }),
  },
}));

import {
  getPendingTranscriptReconcile,
  registerPendingTranscriptReconcile,
  useTranscriptStore,
} from '../useTranscriptStore';
import type { RemoteTranscription } from '@/data/remote/transcriptionsApi';

function remoteRow(overrides: Partial<RemoteTranscription> = {}): RemoteTranscription {
  return {
    id: 'cloud-1',
    client_transcription_id: 'client-1',
    text: 'Dictated on Mac',
    raw_text: 'dictated on mac',
    word_count: 3,
    source: 'desktop',
    provider: 'cloud',
    model: null,
    language: 'en',
    audio_duration_ms: 2500,
    status: 'completed',
    deleted_at: null,
    created_at: '2026-12-05T14:00:00.000Z',
    updated_at: '2026-12-05T14:00:01.000Z',
    ...overrides,
  };
}

describe('useTranscriptStore sync actions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPersistedTranscripts = [];
    mockPendingDeletes = [];
    useTranscriptStore.setState({
      transcripts: [],
      currentTranscript: null,
      isLoading: false,
      isLoaded: true,
      error: null,
    });
  });

  it('inserts remote transcripts, ignores usage-only rows with empty text, and deduplicates by client ID', async () => {
    await useTranscriptStore.getState().addTranscript({
      id: 'client-local',
      text: 'Dictated on iPhone',
      provider: 'cloud',
      jobId: 'client-local',
    });

    await useTranscriptStore.getState().applySyncedTranscriptions([
      remoteRow({ id: 'cloud-usage-only', client_transcription_id: 'u-1', text: '   ' }),
      remoteRow({
        id: 'cloud-local-match',
        client_transcription_id: 'client-local',
        text: 'Dictated on iPhone',
      }),
      remoteRow({
        id: 'cloud-mac-1',
        client_transcription_id: 'mac-1',
        text: 'Dictated on Mac',
        provider: 'groq',
      }),
    ]);

    const rows = useTranscriptStore.getState().transcripts;
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === 'client-local')?.cloudId).toBe('cloud-local-match');
    expect(rows.find((r) => r.id === 'mac-1')).toMatchObject({
      cloudId: 'cloud-mac-1',
      text: 'Dictated on Mac',
      originalText: 'dictated on mac',
      spokenDurationMs: 2500,
      provider: 'cloud',
      status: 'completed',
    });
  });

  it('removes local rows when a remote tombstone arrives', async () => {
    await useTranscriptStore
      .getState()
      .applySyncedTranscriptions([
        remoteRow({ id: 'cloud-1', client_transcription_id: 'mac-1', text: 'Hello' }),
      ]);
    expect(useTranscriptStore.getState().transcripts).toHaveLength(1);

    await useTranscriptStore.getState().applySyncedTranscriptions([
      remoteRow({
        id: 'cloud-1',
        client_transcription_id: 'mac-1',
        text: '',
        deleted_at: '2026-12-06T00:00:00.000Z',
      }),
    ]);

    expect(useTranscriptStore.getState().transcripts).toHaveLength(0);
  });

  it('queues cloud delete and triggers sync when deleting a synced transcript', async () => {
    await useTranscriptStore
      .getState()
      .applySyncedTranscriptions([
        remoteRow({ id: 'cloud-9', client_transcription_id: 'mac-9', text: 'Delete me' }),
      ]);
    jest.clearAllMocks();

    await useTranscriptStore.getState().deleteTranscript('mac-9');

    expect(mockQueueTranscriptionDelete).toHaveBeenCalledWith('cloud-9');
    expect(mockRequestSync).toHaveBeenCalledWith('after-write');
  });

  it('does not trigger sync for localOnly transcripts', async () => {
    await useTranscriptStore.getState().addTranscript({
      id: 'local-only-1',
      text: 'Stay on device',
      provider: 'local',
      localOnly: true,
    });

    expect(mockRequestSync).not.toHaveBeenCalled();
  });

  it('drops cloud IDs on anonymous account link and wipes on account switch without queueing deletes', async () => {
    await useTranscriptStore
      .getState()
      .applySyncedTranscriptions([
        remoteRow({ id: 'cloud-1', client_transcription_id: 'anon-1', text: 'Keep me' }),
      ]);
    await useTranscriptStore.getState().dropCloudIdsForAccountLink();
    expect(useTranscriptStore.getState().transcripts[0]?.cloudId).toBeUndefined();
    expect(useTranscriptStore.getState().transcripts[0]?.text).toBe('Keep me');

    await useTranscriptStore.getState().resetForAccountSwitch();
    expect(useTranscriptStore.getState().transcripts).toEqual([]);
    expect(mockQueueTranscriptionDelete).not.toHaveBeenCalled();
    const { AppGroupStorage, APP_GROUP_KEYS } =
      require('../../../modules/app-group-storage/src') as {
        AppGroupStorage: { removeItem: jest.Mock };
        APP_GROUP_KEYS: Record<string, string>;
      };
    expect(AppGroupStorage.removeItem).toHaveBeenCalledWith(
      APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT,
    );
  });

  it('skips pending cloud deletes during pull, preserves desktop metadata, and discards stale epoch pages', async () => {
    mockPendingDeletes = [{ cloudId: 'cloud-pending-delete', attempts: 0 }];
    const epochBeforeClear = useTranscriptStore.getState().getHistoryEpoch();

    await useTranscriptStore.getState().applySyncedTranscriptions(
      [
        remoteRow({
          id: 'cloud-pending-delete',
          client_transcription_id: 'del-1',
          text: 'Should not resurrect',
        }),
        remoteRow({
          id: 'cloud-local-file',
          client_transcription_id: 'desk-1',
          text: 'Uploaded file from desktop',
          provider: 'local-whisper',
          source: 'file',
        }),
      ],
      epochBeforeClear,
    );

    const rows = useTranscriptStore.getState().transcripts;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cloudId: 'cloud-local-file',
      provider: 'local',
      requestContext: 'file',
    });

    await useTranscriptStore.getState().clearTranscripts();
    expect(mockQueueTranscriptionDelete).toHaveBeenCalledWith('cloud-local-file');

    // A stale pull page started before clearTranscripts must be discarded.
    await useTranscriptStore
      .getState()
      .applySyncedTranscriptions(
        [remoteRow({ id: 'cloud-stale', client_transcription_id: 'stale-1', text: 'Stale' })],
        epochBeforeClear,
      );
    expect(useTranscriptStore.getState().transcripts).toHaveLength(0);
  });

  it('queues cloud delete when a transcript is deleted while its batch-create is in flight', async () => {
    const epoch = useTranscriptStore.getState().getAccountSwitchEpoch();
    await useTranscriptStore.getState().markTranscriptionsSynced(
      [
        {
          localId: 'deleted-mid-flight',
          cloudId: 'cloud-orphan-1',
          clientTranscriptionId: 'cid-orphan',
          syncedAt: Date.now(),
        },
      ],
      epoch,
    );

    expect(mockQueueTranscriptionDelete).toHaveBeenCalledWith('cloud-orphan-1');
    expect(mockRequestSync).toHaveBeenCalledWith('after-write');
  });

  it('ignores stale push acks after resetForAccountSwitch without queueing cloud deletes', async () => {
    await useTranscriptStore.getState().addTranscript({
      id: 'user-a-local',
      text: 'User A dictation',
      provider: 'cloud',
    });
    const epochBeforeSwitch = useTranscriptStore.getState().getAccountSwitchEpoch();

    await useTranscriptStore.getState().resetForAccountSwitch();
    mockQueueTranscriptionDelete.mockClear();
    mockRequestSync.mockClear();

    await useTranscriptStore.getState().markTranscriptionsSynced(
      [
        {
          localId: 'user-a-local',
          cloudId: 'cloud-user-a-1',
          clientTranscriptionId: 'user-a-local',
          syncedAt: Date.now(),
        },
      ],
      epochBeforeSwitch,
    );

    expect(mockQueueTranscriptionDelete).not.toHaveBeenCalled();
    expect(mockRequestSync).not.toHaveBeenCalled();
  });

  it('skips queueing cloud deletes when clearTranscripts is called with deleteFromCloud false', async () => {
    await useTranscriptStore
      .getState()
      .applySyncedTranscriptions([
        remoteRow({ id: 'cloud-keep', client_transcription_id: 'keep-1', text: 'Keep in cloud' }),
      ]);

    await useTranscriptStore.getState().clearTranscripts({ deleteFromCloud: false });

    expect(useTranscriptStore.getState().transcripts).toEqual([]);
    expect(mockQueueTranscriptionDelete).not.toHaveBeenCalled();
    expect(mockRequestSync).not.toHaveBeenCalled();
  });

  it('preserves jobId as clientTranscriptionId when retrying a failed keyboard transcript', async () => {
    const { transcribeAndCleanup } = require('@/lib/transcribeAndCleanup') as {
      transcribeAndCleanup: jest.Mock;
    };
    const { transcriptAudioExists } = require('@/lib/transcriptAudio') as {
      transcriptAudioExists: jest.Mock;
    };
    transcriptAudioExists.mockResolvedValueOnce(true);
    transcribeAndCleanup.mockResolvedValueOnce({
      text: 'Recovered keyboard text',
      originalText: 'recovered keyboard text',
      transcription: {
        duration: 4,
        provider: 'cloud',
        inferenceRoute: { provider: 'cloud', modelId: 'whisper' },
      },
    });

    await useTranscriptStore.getState().addFailedTranscript({
      id: 'kb-failed-1',
      jobId: 'kb-job-uuid-42',
      audioUrl: 'file:///retained/kb.m4a',
      provider: 'cloud',
      errorMessage: 'Network lost',
    });

    const retried = await useTranscriptStore.getState().retryTranscript('kb-failed-1');
    expect(retried.clientTranscriptionId).toBe('kb-job-uuid-42');
    expect(transcribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ clientTranscriptionId: 'kb-job-uuid-42' }),
    );
  });

  it('tracks overlapping and rejecting transcript reconciles until all settle', async () => {
    expect(getPendingTranscriptReconcile()).toBeNull();
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<void>((_resolve, reject) => {
      rejectSecond = reject;
    });

    registerPendingTranscriptReconcile(first);
    registerPendingTranscriptReconcile(second);
    const pending = getPendingTranscriptReconcile();
    expect(pending).not.toBeNull();

    // Even if the second promise rejects first, the tracker stays active until the first finishes.
    rejectSecond(new Error('reconcile failed'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(getPendingTranscriptReconcile()).not.toBeNull();

    resolveFirst();
    await expect(pending).resolves.toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(getPendingTranscriptReconcile()).toBeNull();
  });
});
