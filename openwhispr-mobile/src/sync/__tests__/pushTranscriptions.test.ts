jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockSyncState = new Map<string, string>();
jest.mock('@/data', () => ({
  notesRepository: {
    getSyncState: jest.fn((key: string) => mockSyncState.get(key) ?? null),
    setSyncState: jest.fn((key: string, value: string) => {
      mockSyncState.set(key, value);
    }),
    clearSyncState: jest.fn((key: string) => {
      mockSyncState.delete(key);
    }),
  },
}));

const mockBatchCreate = jest.fn();
const mockBatchDelete = jest.fn();
jest.mock('@/data/remote/transcriptionsApi', () => ({
  batchCreateTranscriptions: (...args: unknown[]) => mockBatchCreate(...args),
  batchDeleteTranscriptions: (...args: unknown[]) => mockBatchDelete(...args),
}));

import type { Transcript } from '@/types';
const mockLoadTranscripts = jest.fn(async () => undefined);
const mockMarkSynced = jest.fn(async () => undefined);
let mockTranscriptStoreState = {
  transcripts: [] as Transcript[],
  isLoaded: true,
  loadTranscripts: mockLoadTranscripts,
  markTranscriptionsSynced: mockMarkSynced,
};
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: {
    getState: () => mockTranscriptStoreState,
  },
}));

import { pushTranscriptions } from '../pushTranscriptions';
import {
  clearPendingTranscriptionDeletes,
  getPendingTranscriptionDeletes,
  queueTranscriptionDelete,
} from '../transcriptionDeleteQueue';

function transcript(overrides: Partial<Transcript> = {}): Transcript {
  return {
    id: 'local-1',
    text: 'Remember to call Alex',
    originalText: 'um remember to call Alex',
    createdAt: Date.parse('2026-12-05T14:30:00.000Z'),
    updatedAt: Date.parse('2026-12-05T14:30:00.000Z'),
    spokenDurationMs: 3200,
    provider: 'cloud',
    status: 'completed',
    ...overrides,
  };
}

describe('pushTranscriptions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSyncState.clear();
    clearPendingTranscriptionDeletes();
    mockTranscriptStoreState = {
      transcripts: [],
      isLoaded: true,
      loadTranscripts: mockLoadTranscripts,
      markTranscriptionsSynced: mockMarkSynced,
    };
  });

  it('pushes only eligible completed transcripts and acknowledges cloud IDs', async () => {
    mockTranscriptStoreState.transcripts = [
      transcript({ id: 'eligible-1', jobId: 'job-1' }),
      transcript({ id: 'already-synced', cloudId: 'cloud-existing' }),
      transcript({ id: 'local-only', localOnly: true }),
      transcript({ id: 'failed-row', status: 'failed' }),
      transcript({ id: 'blank-row', text: '   ' }),
    ];
    mockBatchCreate.mockResolvedValueOnce([
      { id: 'cloud-new-1', client_transcription_id: 'job-1' },
    ]);

    await pushTranscriptions();

    expect(mockBatchCreate).toHaveBeenCalledTimes(1);
    expect(mockBatchCreate).toHaveBeenCalledWith([
      {
        client_transcription_id: 'job-1',
        text: 'Remember to call Alex',
        raw_text: 'um remember to call Alex',
        provider: 'cloud',
        model: null,
        audio_duration_ms: 3200,
        status: 'completed',
        created_at: '2026-12-05T14:30:00.000Z',
      },
    ]);
    expect(mockMarkSynced).toHaveBeenCalledWith([
      expect.objectContaining({
        localId: 'eligible-1',
        cloudId: 'cloud-new-1',
        clientTranscriptionId: 'job-1',
      }),
    ]);
  });

  it('drains queued cloud deletes and drops unconfirmed IDs after two attempts', async () => {
    queueTranscriptionDelete('cloud-del-1');
    queueTranscriptionDelete('cloud-stale');
    mockBatchDelete.mockResolvedValueOnce(['cloud-del-1']);

    await pushTranscriptions();

    expect(mockBatchDelete).toHaveBeenCalledWith(['cloud-del-1', 'cloud-stale']);
    expect(getPendingTranscriptionDeletes()).toEqual([{ cloudId: 'cloud-stale', attempts: 1 }]);

    mockBatchDelete.mockResolvedValueOnce([]);
    await pushTranscriptions();
    expect(getPendingTranscriptionDeletes()).toEqual([]);
  });

  it('rethrows POLICY_CLOUD_BACKUP_BLOCKED without swallowing it', async () => {
    mockTranscriptStoreState.transcripts = [transcript({ id: 'eligible-1' })];
    const policyError = Object.assign(new Error('blocked'), {
      status: 403,
      code: 'POLICY_CLOUD_BACKUP_BLOCKED',
    });
    mockBatchCreate.mockRejectedValueOnce(policyError);

    await expect(pushTranscriptions()).rejects.toBe(policyError);
  });

  it('rethrows 404 endpoint-unavailable errors so syncEngine can latch availability', async () => {
    mockTranscriptStoreState.transcripts = [transcript({ id: 'eligible-1' })];
    const missingEndpoint = Object.assign(new Error('Not Found'), { status: 404 });
    mockBatchCreate.mockRejectedValueOnce(missingEndpoint);

    await expect(pushTranscriptions()).rejects.toBe(missingEndpoint);
  });
});
