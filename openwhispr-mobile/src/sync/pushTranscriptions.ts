import * as Sentry from '@sentry/react-native';
import {
  batchCreateTranscriptions,
  batchDeleteTranscriptions,
  type TranscriptionPushInput,
} from '@/data/remote/transcriptionsApi';
import { useTranscriptStore, type TranscriptionSyncAck } from '@/store/useTranscriptStore';
import type { Transcript } from '@/types';
import { SyncCancelledError, uncheckedSync, type SyncCheckpoint } from './syncContext';
import {
  getPendingTranscriptionDeletes,
  settleTranscriptionDeletes,
} from './transcriptionDeleteQueue';

const PUSH_BATCH_SIZE = 100;

interface ApiErrorLike {
  status?: number;
  code?: string;
}

function isHttpStatus(error: unknown, status: number): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as ApiErrorLike).status === status;
}

function isEndpointUnavailableStatus(error: unknown): boolean {
  return isHttpStatus(error, 404) || isHttpStatus(error, 405) || isHttpStatus(error, 501);
}

function isPolicyCloudBackupBlocked(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as ApiErrorLike;
  return e.status === 403 && e.code === 'POLICY_CLOUD_BACKUP_BLOCKED';
}

function isTerminal(error: unknown): boolean {
  return isHttpStatus(error, 400) || isHttpStatus(error, 409);
}

function audioDurationMsFor(transcript: Transcript): number | null {
  if (typeof transcript.spokenDurationMs === 'number' && transcript.spokenDurationMs > 0) {
    return Math.round(transcript.spokenDurationMs);
  }
  if (typeof transcript.duration === 'number' && transcript.duration > 0) {
    return Math.round(transcript.duration * 1000);
  }
  return null;
}

function safeCreatedAtIso(createdAt: number): string {
  return Number.isFinite(createdAt)
    ? new Date(createdAt).toISOString()
    : new Date().toISOString();
}

type CreateItem = {
  localId: string;
  payload: TranscriptionPushInput;
};

function toPushInput(transcript: Transcript): CreateItem {
  const clientTranscriptionId =
    transcript.clientTranscriptionId ?? transcript.jobId ?? transcript.id;
  return {
    localId: transcript.id,
    payload: {
      client_transcription_id: clientTranscriptionId,
      text: transcript.text,
      raw_text: transcript.originalText ?? null,
      provider: transcript.provider ?? null,
      model: transcript.inferenceRoute?.modelId ?? null,
      audio_duration_ms: audioDurationMsFor(transcript),
      status: 'completed',
      created_at: safeCreatedAtIso(transcript.createdAt),
    },
  };
}

async function createAndAcknowledge(
  items: CreateItem[],
  checkpoint: SyncCheckpoint,
  accountSwitchEpoch: number,
): Promise<void> {
  checkpoint(true);
  const created = await batchCreateTranscriptions(items.map((item) => item.payload));
  checkpoint();

  const byClientId = new Map(created.map((row) => [row.client_transcription_id, row]));
  const syncedAt = Date.now();
  const acks: TranscriptionSyncAck[] = [];
  let unmatched = 0;

  for (const item of items) {
    const remote = byClientId.get(item.payload.client_transcription_id);
    if (remote) {
      acks.push({
        localId: item.localId,
        cloudId: remote.id,
        clientTranscriptionId: item.payload.client_transcription_id,
        syncedAt,
      });
    } else {
      unmatched += 1;
    }
  }

  if (acks.length > 0) {
    await useTranscriptStore.getState().markTranscriptionsSynced(acks, accountSwitchEpoch);
  }
  if (unmatched > 0) {
    Sentry.captureMessage(
      `pushTranscriptions: ${unmatched}/${items.length} create rows had no matching server response`,
      'warning',
    );
  }
}

export async function pushTranscriptions(checkpoint: SyncCheckpoint = uncheckedSync): Promise<void> {
  checkpoint();
  const accountSwitchEpoch = useTranscriptStore.getState().getAccountSwitchEpoch();

  const pendingDeletes = getPendingTranscriptionDeletes();
  for (let i = 0; i < pendingDeletes.length; i += PUSH_BATCH_SIZE) {
    const chunk = pendingDeletes.slice(i, i + PUSH_BATCH_SIZE);
    const ids = chunk.map((entry) => entry.cloudId);
    try {
      checkpoint(true);
      const deleted = await batchDeleteTranscriptions(ids);
      checkpoint();
      settleTranscriptionDeletes(ids, deleted);
    } catch (error) {
      if (error instanceof SyncCancelledError) throw error;
      checkpoint();
      if (isPolicyCloudBackupBlocked(error) || isEndpointUnavailableStatus(error)) throw error;
      Sentry.captureException(error, { tags: { sync: 'pushTranscriptions.delete' } });
      // Stop on transient/auth/rate-limit failures rather than hammering remaining chunks.
      return;
    }
  }

  const pendingCreates = (await useTranscriptStore.getState().getUnsyncedTranscripts()).map(
    toPushInput,
  );
  checkpoint();

  for (let i = 0; i < pendingCreates.length; i += PUSH_BATCH_SIZE) {
    const chunk = pendingCreates.slice(i, i + PUSH_BATCH_SIZE);
    try {
      await createAndAcknowledge(chunk, checkpoint, accountSwitchEpoch);
    } catch (error) {
      if (error instanceof SyncCancelledError) throw error;
      checkpoint();
      if (isPolicyCloudBackupBlocked(error) || isEndpointUnavailableStatus(error)) throw error;
      if (isTerminal(error)) {
        if (chunk.length === 1) {
          await useTranscriptStore
            .getState()
            .markTranscriptionsRejected([chunk[0].localId], accountSwitchEpoch);
          Sentry.captureException(error, { tags: { sync: 'pushTranscriptions.create.terminal' } });
          continue;
        }
        // Isolate a single malformed row so it does not poison valid rows in the same batch.
        for (const item of chunk) {
          try {
            await createAndAcknowledge([item], checkpoint, accountSwitchEpoch);
          } catch (itemError) {
            if (itemError instanceof SyncCancelledError) throw itemError;
            checkpoint();
            if (isPolicyCloudBackupBlocked(itemError) || isEndpointUnavailableStatus(itemError)) {
              throw itemError;
            }
            if (isTerminal(itemError)) {
              await useTranscriptStore
                .getState()
                .markTranscriptionsRejected([item.localId], accountSwitchEpoch);
              Sentry.captureException(itemError, {
                tags: { sync: 'pushTranscriptions.create.terminal' },
              });
            } else {
              Sentry.captureException(itemError, { tags: { sync: 'pushTranscriptions.create' } });
              return;
            }
          }
        }
      } else {
        Sentry.captureException(error, { tags: { sync: 'pushTranscriptions.create' } });
        return;
      }
    }
  }
}
