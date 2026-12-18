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

const mockFetchTranscriptions = jest.fn();
jest.mock('@/data/remote/transcriptionsApi', () => ({
  fetchTranscriptions: (...args: unknown[]) => mockFetchTranscriptions(...args),
}));

let mockHistoryEpoch = 1;
const mockApplySyncedTranscriptions = jest.fn(async () => undefined);
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: {
    getState: () => ({
      getHistoryEpoch: () => mockHistoryEpoch,
      applySyncedTranscriptions: mockApplySyncedTranscriptions,
    }),
  },
}));

import { pullTranscriptions } from '../pullTranscriptions';
import { TRANSCRIPTIONS_CURSOR_KEY } from '../pullCursors';
import { SyncStalledError } from '../syncContext';
import type { RemoteTranscription } from '@/data/remote/transcriptionsApi';

function remoteRow(overrides: Partial<RemoteTranscription> = {}): RemoteTranscription {
  return {
    id: 'cloud-1',
    client_transcription_id: 'client-1',
    text: 'Synced dictation',
    raw_text: 'synced dictation',
    word_count: 2,
    source: 'desktop',
    provider: 'cloud',
    model: null,
    language: 'en',
    audio_duration_ms: 4200,
    status: 'completed',
    deleted_at: null,
    created_at: '2026-12-05T14:00:00.000Z',
    updated_at: '2026-12-05T14:00:01.000Z',
    ...overrides,
  };
}

describe('pullTranscriptions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSyncState.clear();
    mockHistoryEpoch = 1;
  });

  it('walks snapshot pages with before cursor, batches apply, and stores normalized max updated_at', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) =>
      remoteRow({
        id: `cloud-${i}`,
        client_transcription_id: `client-${i}`,
        created_at: `2026-12-05T14:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        updated_at: `2026-12-05T15:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      }),
    );
    const secondPage = [
      remoteRow({
        id: 'cloud-100',
        client_transcription_id: 'client-100',
        created_at: '2026-12-04T10:00:00.000Z',
        updated_at: '2026-12-05T16:00:00.500Z',
      }),
    ];

    mockFetchTranscriptions
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    await pullTranscriptions();

    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(1, { limit: 100, before: undefined });
    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(2, {
      limit: 100,
      before: firstPage[99].created_at,
    });
    expect(mockApplySyncedTranscriptions).toHaveBeenCalledTimes(1);
    expect(mockApplySyncedTranscriptions).toHaveBeenCalledWith(
      [...firstPage, ...secondPage],
      1,
    );
    expect(mockSyncState.get(TRANSCRIPTIONS_CURSOR_KEY)).toBe('2026-12-05T16:00:00.500Z');
  });

  it('steps +1ms past a 100-row tied-timestamp delta batch so newer rows still pull without stalling', async () => {
    mockSyncState.set(TRANSCRIPTIONS_CURSOR_KEY, '2026-12-05T15:50:00.000Z');
    const tiedBatch = Array.from({ length: 100 }, (_, i) =>
      remoteRow({
        id: `cloud-batch-${i}`,
        client_transcription_id: `client-batch-${i}`,
        updated_at: '2026-12-05T16:00:00.000Z',
      }),
    );
    const newerRow = remoteRow({
      id: 'cloud-newer',
      client_transcription_id: 'client-newer',
      updated_at: '2026-12-05T16:01:00.000Z',
    });

    mockFetchTranscriptions
      .mockResolvedValueOnce(tiedBatch) // since = 15:49:50.000Z -> advances to 16:00:00.000Z
      .mockResolvedValueOnce(tiedBatch) // since = 16:00:00.000Z (inclusive >=) -> steps to 16:00:00.001Z
      .mockResolvedValueOnce([newerRow]); // since = 16:00:00.001Z -> returns newer row

    await pullTranscriptions();

    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(1, {
      limit: 100,
      since: '2026-12-05T15:49:50.000Z',
    });
    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(2, {
      limit: 100,
      since: '2026-12-05T16:00:00.000Z',
    });
    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(3, {
      limit: 100,
      since: '2026-12-05T16:00:00.001Z',
    });
    expect(mockSyncState.get(TRANSCRIPTIONS_CURSOR_KEY)).toBe('2026-12-05T16:01:00.000Z');
  });

  it('applies delta overlap on subsequent pulls and throws SyncStalledError when the server ignores since', async () => {
    mockSyncState.set(TRANSCRIPTIONS_CURSOR_KEY, '2026-12-05T16:00:00.000Z');
    const stuckPage = Array.from({ length: 100 }, (_, i) =>
      remoteRow({
        id: `cloud-${i}`,
        // Server ignores since and keeps returning rows at the overlap-adjusted timestamp.
        updated_at: '2026-12-05T15:59:50.000Z',
      }),
    );
    mockFetchTranscriptions
      .mockResolvedValueOnce(stuckPage)
      .mockResolvedValueOnce(stuckPage);

    await expect(pullTranscriptions()).rejects.toBeInstanceOf(SyncStalledError);

    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(1, {
      limit: 100,
      since: '2026-12-05T15:59:50.000Z',
    });
    expect(mockFetchTranscriptions).toHaveBeenNthCalledWith(2, {
      limit: 100,
      since: '2026-12-05T15:59:50.001Z',
    });
    expect(mockSyncState.get(TRANSCRIPTIONS_CURSOR_KEY)).toBe('2026-12-05T16:00:00.000Z');
  });

  it('leaves cursor untouched when initial snapshot is empty', async () => {
    mockFetchTranscriptions.mockResolvedValueOnce([]);

    await pullTranscriptions();

    expect(mockApplySyncedTranscriptions).not.toHaveBeenCalled();
    expect(mockSyncState.has(TRANSCRIPTIONS_CURSOR_KEY)).toBe(false);
  });
});
