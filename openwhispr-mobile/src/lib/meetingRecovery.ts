import 'expo-sqlite/localStorage/install';
import { AppState, type AppStateStatus } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Network from 'expo-network';
import type { Note, NotesRepository } from '@/data';
import { notesRepository } from '@/data';
import { calendarEventKeyFromNote } from '@/lib/calendar/upcomingMeetings';
import { activeMeetingNoteId } from '@/lib/notes/activeMeeting';
import { discardEmptyRecording } from '@/lib/notes/wavRange';
import { sweepStaleRecorderFiles } from '@/lib/recorderFileSweep';
import { isCaptureLeaseHeld } from '@/lib/captureLease';
import { canTransition } from '@/lib/diarization/transcriptionStatus';
import { tryParseNoteTimestamp } from '@/lib/parseNoteTimestamp';
import { isSummaryInProgress } from '@/lib/notes/summaryStatus';
import { Sentry } from '@/lib/sentry';
import {
  clearPendingBackfill,
  isManagedMeetingAudioUri,
  meetingRecordingUri,
  hasPendingBackfillFile,
  readPendingBackfill,
  readPendingBackfillState,
  savePendingBackfill,
} from '@/lib/transcriptAudio';
import {
  errorCode,
  isDeviceOnline,
  owedWindowsFromSegments,
  recordingDurationMs,
} from '@/lib/notes/meetingPostPass';
import type { AudioWindow } from '@/services/transcription/realtimeReconnect';
import { useNotesStore } from '@/store/useNotesStore';
import type { TranscriptionStatus } from '@/types';
import { LivePCMStreaming } from '../../modules/live-pcm-streaming/src';

export const MEETING_RESUME_MARKER_PREFIX = 'meetingResumeAttempted:';
export const MEETING_SUMMARY_RESUME_MARKER_PREFIX = 'meetingSummaryResumeAttempted:';

const RUNTIME_STARTED_AT_MS = Date.now();

// In a fresh process nothing is running a meeting pipeline, so a meeting note in
// any of these states was orphaned when its previous process died.
const ORPHANED_STATUSES: ReadonlySet<string> = new Set(['recording', 'transcribing', 'diarizing']);

/**
 * Notes launch recovery is still finishing. Their recovery labels speakers from the recording
 * before it resumes the owed audio, which deletes the recording, so the foreground resume
 * leaves them to it.
 */
const notesInLaunchRecovery = new Set<number>();

export function isFinishingLaunchRecovery(noteId: number): boolean {
  return notesInLaunchRecovery.has(noteId);
}

/** A recording this old is past any Retry worth keeping it for. */
export const STALE_RECORDING_MS = 7 * 24 * 60 * 60 * 1000;

export interface MeetingRecoveryDeps {
  listNotes(): Note[];
  markFailed(noteId: number): void;
  /** Returns to idle only when the managed file is missing or empty. */
  releaseEmptyCapture(noteId: number): Promise<boolean>;
  /** done → failed through the legal moves, for a done note whose audio was never transcribed. */
  reopenAsFailed(noteId: number): void;
  /** Settles once a resume can run without iOS suspending it. */
  waitUntilActive(): Promise<void>;
  resume(noteId: number): Promise<void>;
  storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  reportError(error: unknown, noteId: number): void;
  /** True when segments are saved for the note. */
  hasTranscript(noteId: number): boolean;
  /** Reopens the note as done with its saved segments. Synchronous so a short background launch still lands it. */
  keepTranscript(noteId: number): void;
  /**
   * Title and AI summary for a note whose transcript was kept, or whose summary pass the last
   * process never finished.
   */
  finishNotes(noteId: number, options?: { onStart?: () => void }): Promise<void>;
  /** Marks a summary that crashed its recovery attempt as failed so the note offers Retry. */
  markSummaryFailed?(noteId: number): void;
  /** Fixes the header of a recording cut off by a kill; false when it is missing or unusable. */
  repairRecording(uri: string): Promise<boolean>;
  recordingUri(noteId: number): string;
  /** Points a note with no recording path at its recording. */
  linkRecording(noteId: number, uri: string): void;
  /** Labels the saved segments from the recording. */
  labelSpeakers(noteId: number): Promise<boolean>;
  hasSpeakerLabels(noteId: number): boolean;
  /** Deletes the recording and any pending-backfill sidecar, and clears the link. */
  discardRecording(noteId: number): Promise<void>;
  /** Null when the age can't be read. */
  recordingAgeMs(uri: string): Promise<number | null>;
  /** Note ids with a pending-backfill sidecar on disk. */
  listPendingBackfills(): Promise<number[]>;
  /** Any note, including ones created in this runtime; null when it is gone. */
  getNote(noteId: number): Note | null;
  recordingExists(noteId: number): Promise<boolean>;
  deletePendingBackfill(noteId: number): Promise<void>;
  /** True when this launch's repair pointed the note back at a recording nothing linked. */
  wasRelinked(noteId: number): boolean;
  isOnline(): Promise<boolean>;
  /** Transcribes what a done meeting's sidecar still owes; never throws. */
  resumeBackfill(noteId: number): Promise<void>;
  /** Done meetings that still link their managed recording, read when called. */
  listProcessedRecordings(): { noteId: number; uri: string }[];
  /** True while the note's sidecar file exists, readable or not. */
  owesBackfill(noteId: number): Promise<boolean>;
  /**
   * The sidecar's windows, or null when it can't be read or marks the whole recording as waiting
   * for the connection, which lists none.
   */
  readPendingBackfill(noteId: number): Promise<AudioWindow[] | null>;
  /** Null when the length can't be read. */
  recordingDurationMs(uri: string): Promise<number | null>;
  /** The saved segments' times. */
  getSegmentTimes(noteId: number): { startMs: number; endMs: number }[];
  /** Rejects when it can't be written. */
  savePendingBackfill(noteId: number, windows: AudioWindow[]): Promise<void>;
  /** True while a meeting records: owed audio then waits, off the live stream's network. */
  isMeetingCapturing(): boolean;
  /** True when the note's sidecar marks its whole recording as waiting for the connection. */
  awaitsConnection(noteId: number): Promise<boolean>;
}

/**
 * Makes sure the note's sidecar lists what its recording still owes; false when it owes nothing.
 * A readable sidecar wins: once written, later launches resume from it rather than derive again.
 * An empty one, left by a backfill that finished before the app died, owes nothing and goes.
 * Otherwise the windows come from the saved segments against the recording's length, and the
 * sidecar is (re)written, or removed when nothing is owed. Rejects when that write fails.
 * A recording whose length can't be read counts as owing: nothing is derived or removed.
 */
async function prepareOwedBackfill(
  noteId: number,
  hasSidecar: boolean,
  deps: MeetingRecoveryDeps,
): Promise<boolean> {
  const listed = hasSidecar ? await deps.readPendingBackfill(noteId) : null;
  if (listed) {
    if (listed.length === 0) await deps.deletePendingBackfill(noteId);
    return listed.length > 0;
  }
  const durationMs = await deps.recordingDurationMs(deps.recordingUri(noteId));
  if (durationMs == null) return true;
  const owed = owedWindowsFromSegments(deps.getSegmentTimes(noteId), durationMs);
  if (owed.length === 0) {
    if (hasSidecar) await deps.deletePendingBackfill(noteId);
    return false;
  }
  await deps.savePendingBackfill(noteId, owed);
  return true;
}

const attempt = async (
  deps: Pick<MeetingRecoveryDeps, 'reportError'>,
  noteId: number,
  work: () => Promise<unknown> | unknown,
): Promise<void> => {
  try {
    await work();
  } catch (error) {
    deps.reportError(error, noteId);
  }
};

/**
 * Settled meetings whose recording is still on disk: drops sidecars nothing can use, deletes
 * stale and leftover recordings, and returns the notes whose owed backfill can be resumed.
 */
async function sweepSettledRecordings(
  notes: Note[],
  /** Sidecars this removes leave the set. */
  pendingBackfills: Set<number>,
  deps: MeetingRecoveryDeps,
): Promise<number[]> {
  for (const noteId of [...pendingBackfills]) {
    await attempt(deps, noteId, async () => {
      if (!deps.getNote(noteId) || !(await deps.recordingExists(noteId))) {
        await deps.deletePendingBackfill(noteId);
        pendingBackfills.delete(noteId);
      }
    });
  }

  const backfills: number[] = [];
  for (const note of notes) {
    if (note.noteType !== 'meeting') continue;
    // Only settled notes: a recording, transcribing or diarizing note may be a meeting this
    // launch is running, and orphans are recovered below.
    if (note.transcriptionStatus !== 'done' && note.transcriptionStatus !== 'failed') continue;
    if (!isManagedMeetingAudioUri(note.id, note.sourceFile)) continue;
    const hasSidecar = note.transcriptionStatus === 'done' && pendingBackfills.has(note.id);
    await attempt(deps, note.id, async () => {
      if (note.transcriptionStatus === 'failed' || hasSidecar) {
        const ageMs = await deps.recordingAgeMs(deps.recordingUri(note.id));
        const status = deps.getNote(note.id)?.transcriptionStatus;
        // Read again: a Retry may have started since the list was read.
        if (
          ageMs != null &&
          ageMs > STALE_RECORDING_MS &&
          (status === 'failed' || status === 'done')
        ) {
          await deps.discardRecording(note.id);
          return;
        }
      }
      // A recording nothing linked (Stop before the session existed, a writer that failed),
      // linked again by this launch's repair.
      if (note.transcriptionStatus === 'done' && !hasSidecar && deps.wasRelinked(note.id)) {
        if (deps.hasTranscript(note.id)) {
          // Only a sidecar marks a done note as a cloud meeting that still owes audio. Without
          // one this may be an on-device meeting, whose audio must never be uploaded, so
          // nothing is derived from its transcript and the leftover goes.
          await deps.discardRecording(note.id);
        } else {
          // Done with nothing transcribed: the recording is the only copy of the meeting, so
          // the note gets Retry (and the 7-day rule) instead of the processed-recording delete.
          deps.reopenAsFailed(note.id);
        }
        return;
      }
      // Stopped offline with nothing heard live: the whole recording goes up through the same
      // resume, which keeps to the account that recorded it and to the backoff.
      if (
        note.transcriptionStatus === 'failed' &&
        pendingBackfills.has(note.id) &&
        (await deps.awaitsConnection(note.id))
      ) {
        backfills.push(note.id);
        return;
      }
      if (!hasSidecar) return;
      if (await prepareOwedBackfill(note.id, hasSidecar, deps)) {
        backfills.push(note.id);
      } else {
        pendingBackfills.delete(note.id);
      }
    });
  }
  return backfills;
}

/**
 * A processed meeting's recording is temporary, but earlier versions kept it, and a discard can
 * fail. Read after the sweep, so recordings the launch repair linked again are listed and ones
 * the sweep discarded are not. A recording whose sidecar still owes audio is kept for its resume.
 */
async function discardProcessedRecordings(deps: MeetingRecoveryDeps): Promise<void> {
  let processed: { noteId: number; uri: string }[] = [];
  try {
    processed = deps.listProcessedRecordings();
  } catch (error) {
    deps.reportError(error, 0);
  }
  for (const { noteId, uri } of processed) {
    if (uri !== deps.recordingUri(noteId)) continue;
    await attempt(deps, noteId, async () => {
      if (await deps.owesBackfill(noteId)) return;
      await deps.discardRecording(noteId);
    });
  }
}

/** Repairs a killed meeting's recording and links it; true when the note has a usable recording. */
async function repairOrphanRecording(note: Note, deps: MeetingRecoveryDeps): Promise<boolean> {
  const uri = deps.recordingUri(note.id);
  let repaired = false;
  try {
    repaired = await deps.repairRecording(uri);
  } catch (error) {
    deps.reportError(error, note.id);
  }
  if (!repaired) return false;
  if (note.sourceFile !== uri) {
    try {
      deps.linkRecording(note.id, uri);
    } catch (error) {
      deps.reportError(error, note.id);
      return false;
    }
  }
  return true;
}

/**
 * After a kept transcript: speakers from the recording, then the audio the transcript misses
 * (which deletes the recording once nothing is left owed, and may already write the notes), or
 * the recording goes; then the notes, keeping a title the resume already gave it.
 */
async function finishKeptMeeting(
  noteId: number,
  hasRecording: boolean,
  owesAudio: boolean,
  deps: MeetingRecoveryDeps,
): Promise<void> {
  if (hasRecording) {
    // A kill after the labels were written leaves them; labelling again only redoes the work.
    if (!deps.hasSpeakerLabels(noteId))
      await attempt(deps, noteId, () => deps.labelSpeakers(noteId));
    if (owesAudio) {
      // Offline, or during a meeting, the recording and its sidecar wait for a later pass.
      if (!deps.isMeetingCapturing() && (await deps.isOnline().catch(() => false))) {
        await attempt(deps, noteId, () => deps.resumeBackfill(noteId));
      }
    } else {
      await attempt(deps, noteId, () => deps.discardRecording(noteId));
    }
  }
  await attempt(deps, noteId, () => deps.finishNotes(noteId));
}

async function recoverOrphan(
  note: Note,
  pendingBackfills: ReadonlySet<number>,
  /** Notes this adds are resumed through their mark with the settled ones. */
  awaitingConnection: number[],
  deps: MeetingRecoveryDeps,
): Promise<void> {
  const markerKey = `${MEETING_RESUME_MARKER_PREFIX}${note.id}`;
  const alreadyAttempted = deps.storage.getItem(markerKey) != null;
  // The note can predate this runtime even when its recording started just now.
  if (activeMeetingNoteId() === note.id) return;
  if (
    note.transcriptionStatus === 'recording' &&
    calendarEventKeyFromNote(note.calendarEventId ?? null) != null &&
    !note.transcript &&
    !deps.hasTranscript(note.id) &&
    (!note.sourceFile || isManagedMeetingAudioUri(note.id, note.sourceFile)) &&
    (await deps.releaseEmptyCapture(note.id))
  ) {
    if (alreadyAttempted) deps.storage.removeItem(markerKey);
    return;
  }
  // A killed meeting's recording was never linked or closed; one stopped normally was linked
  // at Stop with a complete header.
  const hasRecording =
    note.transcriptionStatus === 'recording'
      ? await repairOrphanRecording(note, deps)
      : isManagedMeetingAudioUri(note.id, note.sourceFile);
  // Segments saved before the note left recording/transcribing/diarizing are a cloud meeting's
  // live transcript: the on-device pipeline only starts on a note without segments (Retry is
  // offered only then) and writes its segments in the same step that ends it done.
  const hasTranscript = deps.hasTranscript(note.id);

  if (hasTranscript) {
    const hadSidecar = pendingBackfills.has(note.id);
    const listOwedAudio = async (): Promise<boolean> => {
      if (!hasRecording) return false;
      try {
        return await prepareOwedBackfill(note.id, hadSidecar, deps);
      } catch (error) {
        deps.reportError(error, note.id);
        // Unsure what the recording holds: keep it.
        return true;
      }
    };
    // With no sidecar, it is written before the keep: once the note is done the launch clean-up
    // keeps its recording only for a sidecar, so a kill in between would delete the audio the
    // transcript misses. The tail after the last utterance and the gaps the stream dropped were
    // known only in memory. A sidecar already there keeps the recording across the keep.
    let owesAudio = hadSidecar ? false : await listOwedAudio();
    let kept = false;
    try {
      deps.keepTranscript(note.id);
      kept = true;
    } catch (error) {
      deps.reportError(error, note.id);
    }
    if (!kept && owesAudio && !hadSidecar) {
      // The note ends failed below, and only a done note's sidecar lists owed audio.
      await attempt(deps, note.id, () => deps.deletePendingBackfill(note.id));
    }
    if (kept) {
      // An empty sidecar goes only now: a kill before the keep would otherwise leave an orphan
      // whose owed audio is derived again, pauses included.
      if (hadSidecar) owesAudio = await listOwedAudio();
      // After the keep: the note is already done, so a background launch killed
      // while waiting loses only the labels, title and summary.
      await deps.waitUntilActive();
      await finishKeptMeeting(note.id, hasRecording, owesAudio, deps);
      return;
    }
  }

  try {
    if (canTransition(note.transcriptionStatus as TranscriptionStatus, 'failed')) {
      deps.markFailed(note.id);
    }
  } catch (error) {
    deps.reportError(error, note.id);
    deps.storage.removeItem(markerKey);
    return;
  }

  // Killed while uploading a recording that waited for the connection: its mark, not Retry,
  // knows the account it may go up under and how often it was tried.
  if (
    hasRecording &&
    !hasTranscript &&
    pendingBackfills.has(note.id) &&
    (await deps.awaitsConnection(note.id))
  ) {
    if (alreadyAttempted) deps.storage.removeItem(markerKey);
    awaitingConnection.push(note.id);
    return;
  }

  // Never over saved segments: a resume transcribes the whole file again and replaces them.
  if (!hasRecording || hasTranscript || alreadyAttempted) {
    if (alreadyAttempted) deps.storage.removeItem(markerKey);
    return;
  }

  // Before the marker: the note is already failed, so a background launch
  // killed while waiting leaves it failed with Retry and no stale marker.
  await deps.waitUntilActive();
  deps.storage.setItem(markerKey, '1');
  try {
    // Sequential on purpose: each resume runs ASR (and on-device, diarization).
    await deps.resume(note.id);
  } catch (error) {
    deps.reportError(error, note.id);
  }
  deps.storage.removeItem(markerKey);
}

/**
 * Recovers meeting notes whose process died mid-recording or mid-pipeline (e.g. iOS
 * terminated the app after a lock-screen End), and tidies settled meetings' recordings.
 *
 * - A meeting with saved segments (a cloud meeting's live transcript) is reopened as done with
 *   them; then its speakers are labelled from the recording, the audio the transcript misses
 *   is transcribed from it, and the recording is deleted once nothing is left owed.
 * - A killed meeting with a recording and no transcript is marked failed and resumed once
 *   through Retry. The marker is set before the resume and cleared when it settles, so a resume
 *   that itself kills the app is not retried on the next launch.
 * - An interrupted calendar meeting with no transcript or audio can be recorded again.
 * - Anything else is marked failed, which surfaces the note's Retry.
 * - A failed meeting's recording older than STALE_RECORDING_MS is deleted, and a done meeting
 *   that still owes audio from its recording gets it transcribed when online, as does a meeting
 *   whose whole recording waits for the connection (killed mid-upload included).
 * - Any other done meeting's recording is deleted: a processed meeting keeps no audio.
 * - A done meeting whose title and summary pass was cut off gets it run again.
 *
 * Safe to run twice; one note's failure never stops the others.
 */
export async function recoverOrphanedMeetings(deps: MeetingRecoveryDeps): Promise<void> {
  const notes = deps.listNotes();
  let pendingBackfills = new Set<number>();
  try {
    pendingBackfills = new Set(await deps.listPendingBackfills());
  } catch (error) {
    deps.reportError(error, 0);
  }

  const backfills = await sweepSettledRecordings(notes, pendingBackfills, deps);
  // Before the orphans: those still read recording, transcribing or diarizing, so none is listed.
  await discardProcessedRecordings(deps);

  const orphans = notes.filter(
    (note) =>
      note.noteType === 'meeting' &&
      note.transcriptionStatus != null &&
      ORPHANED_STATUSES.has(note.transcriptionStatus),
  );
  for (const note of orphans) {
    // Before its wait for the app to be active, which a foreground resume can start in.
    notesInLaunchRecovery.add(note.id);
    try {
      await attempt(deps, note.id, () => recoverOrphan(note, pendingBackfills, backfills, deps));
    } finally {
      notesInLaunchRecovery.delete(note.id);
    }
  }

  // Read at launch, so these marks are the last process's: a summary Stop left on its way when
  // the app died. Their transcripts are done, so nothing here needs the recording. One that
  // failed keeps its Retry.
  const orphanIds = new Set(orphans.map((note) => note.id));
  const unfinishedSummaries = notes.filter(
    (note) =>
      note.noteType === 'meeting' &&
      note.transcriptionStatus === 'done' &&
      isSummaryInProgress(note.summaryStatus) &&
      !orphanIds.has(note.id),
  );
  if (unfinishedSummaries.length > 0) {
    // An on-device summary started in the background would be suspended.
    await deps.waitUntilActive();
    for (const note of unfinishedSummaries) {
      const markerKey = `${MEETING_SUMMARY_RESUME_MARKER_PREFIX}${note.id}`;
      // Re-read after awaiting orphans/active: sync, a manual action, or delete may have settled it.
      const current = deps.getNote(note.id);
      if (
        !current ||
        current.deletedAt != null ||
        current.transcriptionStatus !== 'done' ||
        !isSummaryInProgress(current.summaryStatus)
      ) {
        if (deps.storage.getItem(markerKey) != null) deps.storage.removeItem(markerKey);
        continue;
      }
      if (deps.storage.getItem(markerKey) != null) {
        deps.storage.removeItem(markerKey);
        deps.markSummaryFailed?.(note.id);
        continue;
      }
      let markerSet = false;
      const markAttempt = (): void => {
        if (markerSet) return;
        markerSet = true;
        deps.storage.setItem(markerKey, '1');
      };
      await attempt(deps, note.id, () => deps.finishNotes(note.id, { onStart: markAttempt }));
      if (markerSet) deps.storage.removeItem(markerKey);
    }
  }

  // Last: each is a run of network requests, and nothing above should wait behind them.
  if (backfills.length === 0) return;
  // A background launch would be suspended mid-upload.
  await deps.waitUntilActive();
  if (await deps.isOnline().catch(() => false)) {
    for (const noteId of backfills) {
      // Checked per note: a meeting started meanwhile must not share its network with uploads.
      if (deps.isMeetingCapturing()) return;
      await attempt(deps, noteId, () => deps.resumeBackfill(noteId));
    }
  }
}

export interface ForegroundBackfillDeps {
  /** Note ids with a pending-backfill sidecar on disk. */
  listPendingBackfills(): Promise<number[]>;
  isOnline(): Promise<boolean>;
  /** Transcribes what a done meeting's sidecar still owes; skips notes it may not touch. */
  resumeBackfill(noteId: number): Promise<void>;
  reportError(error: unknown, noteId: number): void;
  /** True while a meeting records: owed audio then waits, off the live stream's network. */
  isMeetingCapturing(): boolean;
  /** Notes launch recovery is still finishing; defaults to this launch's own recovery. */
  isFinishingLaunchRecovery?(noteId: number): boolean;
  /** Whether the app is in the foreground now; a connection back in the background waits for it. */
  isAppActive?(): boolean;
}

export interface ForegroundBackfillResumer {
  /** The app-state listener. */
  (state: AppStateStatus): void;
  /** The network-state listener: `isConnected` as the platform reports it, unknown included. */
  onNetworkChange(isConnected: boolean | null | undefined): void;
}

/**
 * A done meeting that still owes audio, or one whose whole recording waits for the connection,
 * would otherwise wait for the next cold launch, which on a phone can be days away. Resumes every
 * owed backfill when the app comes back from the background online, and when the connection
 * comes back while the app is in the foreground: one pass per return, one pass at a time.
 */
export function createForegroundBackfillResumer(
  deps: ForegroundBackfillDeps,
): ForegroundBackfillResumer {
  let wasInBackground = false;
  let wasOffline = false;
  let running = false;
  const isRecovering = deps.isFinishingLaunchRecovery ?? isFinishingLaunchRecovery;
  const runPass = async (): Promise<void> => {
    try {
      if (deps.isMeetingCapturing()) return;
      const noteIds = await deps.listPendingBackfills();
      if (noteIds.length === 0 || !(await deps.isOnline().catch(() => false))) return;
      for (const noteId of noteIds) {
        if (deps.isMeetingCapturing()) return;
        // Recovery labels its speakers first, then resumes the owed audio itself.
        if (isRecovering(noteId)) continue;
        await attempt(deps, noteId, () => deps.resumeBackfill(noteId));
      }
    } catch (error) {
      deps.reportError(error, 0);
    }
  };
  const start = (): void => {
    running = true;
    runPass()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  const onAppStateChange = (state: AppStateStatus): void => {
    if (state === 'background') {
      wasInBackground = true;
      return;
    }
    // 'inactive' → 'active' alone is Control Centre or a system alert, not a return.
    if (state !== 'active' || !wasInBackground || running) return;
    wasInBackground = false;
    start();
  };
  const onNetworkChange = (isConnected: boolean | null | undefined): void => {
    // Unknown is not a return: only a phone seen offline coming back online is.
    if (isConnected !== true) {
      if (isConnected === false) wasOffline = true;
      return;
    }
    // In the background iOS would suspend the uploads; the return to the app runs the pass.
    if (!wasOffline || running || !(deps.isAppActive?.() ?? true)) return;
    wasOffline = false;
    start();
  };
  return Object.assign(onAppStateChange, { onNetworkChange });
}

const MEETING_RECORDING_FILE = /^meeting-(\d+)\.wav$/;

export interface MeetingRecordingRepairDeps {
  /** File names in the directory meeting recordings are saved to. */
  listRecordingFiles(): Promise<string[]>;
  getNote(noteId: number): Note | null;
  recordingUri(noteId: number): string;
  restorePath(noteId: number, uri: string): void;
  deleteFile(uri: string): void;
}

/**
 * Sync pulls used to erase a meeting's recording path, leaving the note with no playback
 * or Retry and its recording on disk with nothing pointing at it. Points each such note
 * back at its recording, and deletes recordings whose note is gone for good (hard-deleted
 * notes can only have deleted their recording through that path) or in the trash, where no
 * sweep would ever reach a recording linked again. Returns the notes it linked.
 */
export async function repairMeetingRecordings(deps: MeetingRecordingRepairDeps): Promise<number[]> {
  const relinked: number[] = [];
  for (const name of await deps.listRecordingFiles()) {
    const noteId = Number(MEETING_RECORDING_FILE.exec(name)?.[1]);
    if (!noteId) continue;
    const note = deps.getNote(noteId);
    const uri = deps.recordingUri(noteId);
    if (!note || note.deletedAt) deps.deleteFile(uri);
    // A note still recording is either this launch's live meeting or a killed one, whose
    // recording recovery repairs before linking it.
    else if (
      note.noteType === 'meeting' &&
      note.sourceFile == null &&
      note.transcriptionStatus !== 'recording'
    ) {
      deps.restorePath(noteId, uri);
      relinked.push(noteId);
    }
  }
  return relinked;
}

interface AppStateLike {
  // React Native 0.88 types AppState.currentState as a plain string, null before it is known.
  currentState: string | null | undefined;
  addEventListener(type: 'change', listener: (state: AppStateStatus) => void): { remove(): void };
}

/**
 * Resolves once the app is foreground-active. A background launch (a finished
 * background upload, a Live Activity button) would otherwise start an on-device
 * pipeline that iOS suspends moments later.
 */
export function waitForAppActive(appState: AppStateLike): Promise<void> {
  if (appState.currentState === 'active') return Promise.resolve();
  return new Promise((resolve) => {
    const subscription = appState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      subscription.remove();
      resolve();
    });
  });
}

/**
 * A note created during this JS runtime has a live pipeline, so it is never an
 * orphan. SQLite stamps `created_at` to the second, so the cutoff is the start of
 * the second the runtime started in.
 */
export function createdBeforeRuntime(
  note: Pick<Note, 'createdAt'>,
  runtimeStartedAtMs: number,
): boolean {
  // The column defaults to datetime('now'), so a missing or unreadable stamp is
  // legacy data; recovering it beats leaving it stuck mid-pipeline.
  const createdAt = tryParseNoteTimestamp(note.createdAt);
  if (!createdAt) return true;
  const cutoffMs = Math.floor(runtimeStartedAtMs / 1000) * 1000;
  return createdAt.getTime() < cutoffMs;
}

let hasStarted = false;

const PENDING_BACKFILL_FILE = /^meeting-(\d+)\.backfill\.json$/;

const listPendingBackfillIds = async (directory: string | null): Promise<number[]> =>
  directory
    ? (await FileSystem.readDirectoryAsync(directory)).flatMap((name) => {
        const noteId = Number(PENDING_BACKFILL_FILE.exec(name)?.[1]);
        return noteId ? [noteId] : [];
      })
    : [];

// Fixed strings and codes only: errors here can carry file paths.
const reportRecoveryError = (error: unknown, noteId?: number): void => {
  Sentry.captureMessage('meeting-recovery-failed', {
    level: 'warning',
    tags: { feature: 'meeting-recovery', error_code: errorCode(error) },
    extra: noteId ? { noteId } : undefined,
  });
};

// Stops between pieces too, since one note's owed audio can be many two-minute uploads.
const resumeOwedBackfill = (noteId: number): Promise<void> =>
  useNotesStore.getState().resumeMeetingBackfill(noteId, { shouldStop: isCaptureLeaseHeld });

type RecoveryRepository = Pick<
  NotesRepository,
  | 'getAllNotes'
  | 'getNoteById'
  | 'getSegments'
  | 'getSpeakers'
  | 'restoreMeetingRecordingPath'
  | 'setSummaryStatus'
  | 'updateNoteMeta'
>;

/** The production wiring for `repairMeetingRecordings`. */
export function createMeetingRecordingRepairDeps(
  directory: string,
  repository: RecoveryRepository,
): MeetingRecordingRepairDeps {
  return {
    listRecordingFiles: () => FileSystem.readDirectoryAsync(directory),
    getNote: (noteId) => repository.getNoteById(noteId),
    recordingUri: meetingRecordingUri,
    restorePath: (noteId, uri) => repository.restoreMeetingRecordingPath(noteId, uri),
    deleteFile: (uri) => {
      FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
      // A note gone for good takes its pending-backfill sidecar with its recording.
      const noteId = Number(/meeting-(\d+)\.wav$/.exec(uri)?.[1]);
      if (noteId) clearPendingBackfill(noteId).catch(() => undefined);
    },
  };
}

/** The production wiring for `recoverOrphanedMeetings`, which decides what it deletes. */
export function createMeetingRecoveryDeps(input: {
  repository: RecoveryRepository;
  directory: string | null;
  runtimeStartedAtMs: number;
  /** Notes this launch's repair pointed back at their recording. */
  relinked: ReadonlySet<number>;
}): MeetingRecoveryDeps {
  const { repository, directory, runtimeStartedAtMs, relinked } = input;
  return {
    listNotes: () =>
      repository.getAllNotes().filter((note) => createdBeforeRuntime(note, runtimeStartedAtMs)),
    markFailed: (noteId) => useNotesStore.getState().transitionStatus(noteId, 'failed'),
    releaseEmptyCapture: async (noteId) => {
      const uri = meetingRecordingUri(noteId);
      if (!(await discardEmptyRecording(uri).catch(() => false))) return false;
      const current = repository.getNoteById(noteId);
      if (!current || current.deletedAt != null || current.transcriptionStatus !== 'recording') {
        return false;
      }
      if (current.sourceFile === uri) {
        repository.updateNoteMeta(noteId, { sourceFile: null });
      }
      useNotesStore.getState().transitionStatus(noteId, 'idle');
      return true;
    },
    reopenAsFailed: (noteId) => {
      // done may only move to transcribing; a kill between the two leaves an orphan with
      // a recording and no transcript, which the next launch marks failed and resumes.
      useNotesStore.getState().transitionStatus(noteId, 'transcribing');
      useNotesStore.getState().transitionStatus(noteId, 'failed');
    },
    waitUntilActive: () => waitForAppActive(AppState),
    hasTranscript: (noteId) => repository.getSegments(noteId).length > 0,
    keepTranscript: (noteId) => useNotesStore.getState().keepCloudMeetingTranscript(noteId),
    finishNotes: (noteId, options) =>
      useNotesStore.getState().finishRecoveredMeetingNotes(noteId, options),
    markSummaryFailed: (noteId) => {
      repository.setSummaryStatus(noteId, 'failed');
      useNotesStore.getState().loadNotes();
    },
    resume: (noteId) =>
      useNotesStore
        .getState()
        .retryMeetingTranscription(noteId)
        .then(() => undefined),
    storage: localStorage,
    reportError: reportRecoveryError,
    repairRecording: (uri) => LivePCMStreaming.repairRecording(uri),
    recordingUri: meetingRecordingUri,
    linkRecording: (noteId, uri) => repository.restoreMeetingRecordingPath(noteId, uri),
    labelSpeakers: (noteId) =>
      useNotesStore
        .getState()
        .labelMeetingSpeakers(noteId, { utteranceTimed: true, exclusive: true }),
    hasSpeakerLabels: (noteId) =>
      repository.getSegments(noteId).some((segment) => !!segment.speakerLabel) &&
      repository.getSpeakers(noteId).length > 0,
    discardRecording: (noteId) => useNotesStore.getState().discardMeetingRecording(noteId),
    recordingAgeMs: async (uri) => {
      const info = await FileSystem.getInfoAsync(uri);
      // modificationTime is in seconds.
      return info.exists && typeof info.modificationTime === 'number'
        ? Date.now() - info.modificationTime * 1000
        : null;
    },
    listPendingBackfills: () => listPendingBackfillIds(directory),
    getNote: (noteId) => repository.getNoteById(noteId),
    // Unsure counts as there, so a sidecar is never dropped on a failed read.
    recordingExists: (noteId) =>
      FileSystem.getInfoAsync(meetingRecordingUri(noteId)).then(
        (info) => info.exists,
        () => true,
      ),
    deletePendingBackfill: clearPendingBackfill,
    wasRelinked: (noteId) => relinked.has(noteId),
    isOnline: isDeviceOnline,
    resumeBackfill: resumeOwedBackfill,
    listProcessedRecordings: () =>
      repository
        .getAllNotes()
        .filter(
          (note) =>
            note.noteType === 'meeting' &&
            note.transcriptionStatus === 'done' &&
            createdBeforeRuntime(note, runtimeStartedAtMs) &&
            isManagedMeetingAudioUri(note.id, note.sourceFile),
        )
        .map((note) => ({ noteId: note.id, uri: meetingRecordingUri(note.id) })),
    owesBackfill: hasPendingBackfillFile,
    readPendingBackfill,
    recordingDurationMs,
    getSegmentTimes: (noteId) =>
      repository.getSegments(noteId).map(({ startMs, endMs }) => ({ startMs, endMs })),
    savePendingBackfill,
    isMeetingCapturing: isCaptureLeaseHeld,
    awaitsConnection: async (noteId) =>
      !!(await readPendingBackfillState(noteId))?.awaitingConnection,
  };
}

/** Runs the sweep once per JS runtime. Call after the notes store is initialized. */
export function startMeetingRecoveryOnce(): void {
  if (hasStarted) return;
  hasStarted = true;
  const directory = FileSystem.documentDirectory;
  // For the app's lifetime. The store runs one backfill per note at a time, so a return to
  // the foreground or of the connection while the launch pass below is still uploading starts
  // nothing twice.
  const resumer = createForegroundBackfillResumer({
    listPendingBackfills: () => listPendingBackfillIds(directory),
    isOnline: isDeviceOnline,
    resumeBackfill: resumeOwedBackfill,
    reportError: reportRecoveryError,
    isMeetingCapturing: isCaptureLeaseHeld,
    isAppActive: () => AppState.currentState === 'active',
  });
  AppState.addEventListener('change', resumer);
  try {
    Network.addNetworkStateListener(({ isConnected }) => resumer.onNetworkChange(isConnected));
  } catch (error) {
    // Without it, a return to the app still resumes the work.
    reportRecoveryError(error);
  }
  // Recorder files a killed app left in Caches; nothing reads them again.
  sweepStaleRecorderFiles();

  // A recording found again can make its meeting resumable, so this runs first.
  const repaired: Promise<number[]> = directory
    ? repairMeetingRecordings(createMeetingRecordingRepairDeps(directory, notesRepository)).catch(
        (error: unknown) => {
          reportRecoveryError(error);
          return [];
        },
      )
    : Promise.resolve([]);
  repaired
    .then((relinkedIds) =>
      recoverOrphanedMeetings(
        createMeetingRecoveryDeps({
          repository: notesRepository,
          directory,
          runtimeStartedAtMs: RUNTIME_STARTED_AT_MS,
          relinked: new Set(relinkedIds),
        }),
      ),
    )
    .catch((error: unknown) => {
      reportRecoveryError(error);
    });
}
