import { notesRepository } from '@/data';

const PENDING_DELETES_KEY = 'transcriptions.pending_deletes';
const MAX_UNCONFIRMED_ATTEMPTS = 2;

export interface PendingTranscriptionDelete {
  cloudId: string;
  attempts: number;
}

function readQueue(): PendingTranscriptionDelete[] {
  const raw = notesRepository.getSyncState(PENDING_DELETES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is PendingTranscriptionDelete =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as PendingTranscriptionDelete).cloudId === 'string' &&
        typeof (entry as PendingTranscriptionDelete).attempts === 'number',
    );
  } catch {
    return [];
  }
}

function writeQueue(entries: PendingTranscriptionDelete[]): void {
  if (entries.length === 0) {
    notesRepository.clearSyncState(PENDING_DELETES_KEY);
  } else {
    notesRepository.setSyncState(PENDING_DELETES_KEY, JSON.stringify(entries));
  }
}

export function getPendingTranscriptionDeletes(): PendingTranscriptionDelete[] {
  return readQueue();
}

export function queueTranscriptionDeletes(cloudIds: string[]): void {
  if (cloudIds.length === 0) return;
  const current = readQueue();
  const existing = new Set(current.map((entry) => entry.cloudId));
  const added: PendingTranscriptionDelete[] = [];
  for (const cloudId of cloudIds) {
    if (!cloudId || existing.has(cloudId)) continue;
    existing.add(cloudId);
    added.push({ cloudId, attempts: 0 });
  }
  if (added.length === 0) return;
  writeQueue([...current, ...added]);
}

export function queueTranscriptionDelete(cloudId: string): void {
  if (!cloudId) return;
  queueTranscriptionDeletes([cloudId]);
}

/**
 * Reconciles a batch-delete response against the queued IDs.
 * Confirmed IDs are removed immediately; unconfirmed IDs (not live in this account's cloud)
 * are retried once before being dropped so a stale ID cannot loop forever.
 */
export function settleTranscriptionDeletes(attemptedIds: string[], confirmedIds: string[]): void {
  const attempted = new Set(attemptedIds);
  const confirmed = new Set(confirmedIds);
  const next: PendingTranscriptionDelete[] = [];

  for (const entry of readQueue()) {
    if (!attempted.has(entry.cloudId)) {
      next.push(entry);
      continue;
    }
    if (confirmed.has(entry.cloudId)) continue;
    const attempts = entry.attempts + 1;
    if (attempts < MAX_UNCONFIRMED_ATTEMPTS) {
      next.push({ cloudId: entry.cloudId, attempts });
    }
  }

  writeQueue(next);
}

export function clearPendingTranscriptionDeletes(): void {
  notesRepository.clearSyncState(PENDING_DELETES_KEY);
}
