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
let mockAccountSwitchEpoch = 3;
const mockGetUnsyncedTranscripts = jest.fn<Promise<Transcript[]>, []>(async () => []);
const mockMarkSynced = jest.fn(async () => undefined);
const mockMarkRejected = jest.fn(async () => undefined);
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: {
    getState: () => ({
      getAccountSwitchEpoch: () => mockAccountSwitchEpoch,
      getUnsyncedTranscripts: mockGetUnsyncedTranscripts,
      markTranscriptionsSynced: mockMarkSynced,
      markTranscriptionsRejected: mockMarkRejected,
    }),
  },
}));

import { pushTranscriptions } from '../pushTranscriptions';
import {
  clearPendingTranscriptionDeletes,
  getPendingTranscriptionDeletes,
  queueTranscriptionDelete,
  queueTranscriptionDeletes,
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
    mockGetUnsyncedTranscripts.mockResolvedValue([]);
  });

  it('pushes unsynced transcripts with clientTranscriptionId and acknowledges cloud IDs', async () => {
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([
      transcript({
        id: 'eligible-1',
        jobId: 'job-1',
        clientTranscriptionId: 'recording-uuid-1',
      }),
    ]);
    mockBatchCreate.mockResolvedValueOnce([
      { id: 'cloud-new-1', client_transcription_id: 'recording-uuid-1' },
    ]);

    await pushTranscriptions();

    expect(mockBatchCreate).toHaveBeenCalledTimes(1);
    expect(mockBatchCreate).toHaveBeenCalledWith([
      {
        client_transcription_id: 'recording-uuid-1',
        text: 'Remember to call Alex',
        raw_text: 'um remember to call Alex',
        provider: 'cloud',
        model: null,
        audio_duration_ms: 3200,
        status: 'completed',
        created_at: '2026-12-05T14:30:00.000Z',
      },
    ]);
    expect(mockMarkSynced).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'eligible-1',
          cloudId: 'cloud-new-1',
          clientTranscriptionId: 'recording-uuid-1',
        }),
      ],
      3,
    );
  });

  it('isolates a terminal 400 row so valid sibling rows still sync and marks only the bad row rejected', async () => {
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([
      transcript({ id: 'bad-row', clientTranscriptionId: 'cid-bad' }),
      transcript({ id: 'good-row', clientTranscriptionId: 'cid-good' }),
    ]);
    const validationError = Object.assign(new Error('Bad Request'), { status: 400 });
    mockBatchCreate
      .mockRejectedValueOnce(validationError)
      .mockRejectedValueOnce(validationError)
      .mockResolvedValueOnce([{ id: 'cloud-good', client_transcription_id: 'cid-good' }]);

    await pushTranscriptions();

    expect(mockMarkRejected).toHaveBeenCalledWith(['bad-row'], 3);
    expect(mockMarkSynced).toHaveBeenCalledWith(
      [expect.objectContaining({ localId: 'good-row', cloudId: 'cloud-good' })],
      3,
    );
  });

  it('handles non-finite createdAt without crashing the batch', async () => {
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([
      transcript({ id: 'weird-date', clientTranscriptionId: 'cid-date', createdAt: Number.NaN }),
    ]);
    mockBatchCreate.mockResolvedValueOnce([
      { id: 'cloud-date', client_transcription_id: 'cid-date' },
    ]);

    await expect(pushTranscriptions()).resolves.toBeUndefined();
    expect(mockMarkSynced).toHaveBeenCalledTimes(1);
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
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([transcript({ id: 'eligible-1' })]);
    const policyError = Object.assign(new Error('blocked'), {
      status: 403,
      code: 'POLICY_CLOUD_BACKUP_BLOCKED',
    });
    mockBatchCreate.mockRejectedValueOnce(policyError);

    await expect(pushTranscriptions()).rejects.toBe(policyError);
  });

  it('rethrows 404 endpoint-unavailable errors so syncEngine can latch availability', async () => {
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([transcript({ id: 'eligible-1' })]);
    const missingEndpoint = Object.assign(new Error('Not Found'), { status: 404 });
    mockBatchCreate.mockRejectedValueOnce(missingEndpoint);

    await expect(pushTranscriptions()).rejects.toBe(missingEndpoint);
  });

  it('aborts remaining create chunks on transient rate-limit or network errors', async () => {
    const rows = Array.from({ length: 150 }, (_, i) =>
      transcript({ id: `local-${i}`, clientTranscriptionId: `cid-${i}` }),
    );
    mockGetUnsyncedTranscripts.mockResolvedValueOnce(rows);
    mockBatchCreate.mockRejectedValueOnce(
      Object.assign(new Error('Too Many Requests'), { status: 429 }),
    );

    await pushTranscriptions();

    expect(mockBatchCreate).toHaveBeenCalledTimes(1);
    expect(mockMarkRejected).not.toHaveBeenCalled();
  });

  it('aborts the 1-by-1 isolation loop immediately when a transient error occurs mid-isolation', async () => {
    mockGetUnsyncedTranscripts.mockResolvedValueOnce([
      transcript({ id: 'row-1', clientTranscriptionId: 'cid-1' }),
      transcript({ id: 'row-2', clientTranscriptionId: 'cid-2' }),
      transcript({ id: 'row-3', clientTranscriptionId: 'cid-3' }),
    ]);
    mockBatchCreate
      .mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { status: 400 }))
      .mockRejectedValueOnce(Object.assign(new Error('Rate limited'), { status: 429 }));

    await pushTranscriptions();

    // 1 batch call + 1 isolated call; must not keep firing calls for row-2 and row-3.
    expect(mockBatchCreate).toHaveBeenCalledTimes(2);
    expect(mockMarkRejected).not.toHaveBeenCalled();
  });

  it('batches multiple cloud delete IDs with deduplication in a single storage write', () => {
    const { notesRepository } = require('@/data') as {
      notesRepository: { setSyncState: jest.Mock };
    };
    notesRepository.setSyncState.mockClear();

    queueTranscriptionDeletes(['cloud-1', 'cloud-2', 'cloud-1', '', 'cloud-3']);

    expect(notesRepository.setSyncState).toHaveBeenCalledTimes(1);
    expect(getPendingTranscriptionDeletes()).toEqual([
      { cloudId: 'cloud-1', attempts: 0 },
      { cloudId: 'cloud-2', attempts: 0 },
      { cloudId: 'cloud-3', attempts: 0 },
    ]);
  });
});
