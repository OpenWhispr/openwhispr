import type { NoteItem, SpaceItem } from "../../types/electron";
import type { NoteSharingService } from "../NoteSharingService";

/**
 * Who besides the user reads a note the assistant writes: nobody (the user's Private), the
 * members of a teamspace, or whoever a share reaches. A space the app can't place counts as
 * read by others, so a write there asks first.
 */
export type NoteAudience =
  | { kind: "private" }
  | { kind: "team"; spaceName: string }
  | { kind: "shared"; remoteShared?: true }
  | { kind: "unknown" };

type AudienceNote = Pick<NoteItem, "is_shared" | "share_token" | "cloud_id"> & {
  left_team?: number | boolean | null;
};
type AudienceSpace = Pick<SpaceItem, "kind" | "name"> | undefined;
const SHARE_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * As SyncService pushes notes without the backup toggle: a teamspace's notes, a shared note
 * (a link or an invitation), and a note that just left a team, whose server row teammates
 * still read until its retraction lands.
 */
export function noteAudience(space: AudienceSpace, note?: AudienceNote): NoteAudience {
  if (space?.kind === "team") return { kind: "team", spaceName: space.name };
  if (note && (note.is_shared || note.share_token || (note.left_team && note.cloud_id))) {
    return { kind: "shared" };
  }
  if (space?.kind === "private") return { kind: "private" };
  return { kind: "unknown" };
}

// What the server said about a backed-up note's sharing. `unreachable`: nothing could be
// learned (offline, a network error or timeout, signed out, a 5xx, no cloud copy). `unknown`:
// the server answered, but not with a clean "private" (a refusal such as SSO_REQUIRED, a
// visibility this build doesn't know, or an access list that failed after the share read).
export type CloudNoteAudience =
  | { kind: "private" }
  | { kind: "shared"; remoteShared?: true }
  | { kind: "unknown" }
  | { kind: "unreachable" };

// Same key as NoteSharingService's SHARE_ACCESS_READ_FAILED.
const SHARE_ACCESS_READ_FAILED = Symbol.for("openwhispr.shareAccessReadFailed");

// A failure that says nothing about who reads the note. Any other answer from the
// server could hide a share, so it asks.
function learnedNothing(error: unknown): boolean {
  if (!error || typeof error !== "object") return true;
  if ((error as Record<symbol, unknown>)[SHARE_ACCESS_READ_FAILED]) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (code === "not_found") return true;
  if (typeof status !== "number") return true;
  return (
    status === 0 ||
    status === 401 ||
    status === 404 ||
    status === 408 ||
    status === 410 ||
    status === 429 ||
    status >= 500
  );
}

// A note pull omits sharing state. A link or access grant from another device
// can therefore be missing locally even after a successful sync. A Private note stays
// private only when the server confirms it or can't be asked at all; any other answer asks.
export async function resolveNoteAudience(
  space: AudienceSpace,
  note: AudienceNote,
  getShareSettings: typeof NoteSharingService.getShareSettings,
  signal?: AbortSignal
): Promise<NoteAudience> {
  const local = noteAudience(space, note);
  if (local.kind !== "private" || !note.cloud_id) return local;
  const cloud = await resolveCloudNoteAudience(note.cloud_id, getShareSettings, signal);
  return cloud.kind === "unreachable" ? local : cloud;
}

/** Whether a cloud answer leaves a locally Private note private. */
export const staysPrivate = (cloud: CloudNoteAudience): boolean =>
  cloud.kind === "private" || cloud.kind === "unreachable";

export async function resolveCloudNoteAudience(
  cloudId: string,
  getShareSettings: typeof NoteSharingService.getShareSettings,
  signal?: AbortSignal
): Promise<CloudNoteAudience> {
  if (signal?.aborted) return { kind: "unreachable" };

  // The read-only cloud IPC can outlive the turn. Don't hold the note lock
  // while waiting for a stalled request after Stop or the lookup deadline.
  let stop!: () => void;
  const stopped = new Promise<null>((resolve) => {
    stop = () => resolve(null);
  });
  const timeout = setTimeout(stop, SHARE_LOOKUP_TIMEOUT_MS);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const state = await Promise.race([getShareSettings(cloudId), stopped]);
    if (state === null) return { kind: "unreachable" };
    const visibility = state?.share?.visibility;
    // Only a confirmed link or invitation sets the sync flag. Access grants
    // alone still need approval but do not opt a private note into sync.
    if (visibility === "link" || visibility === "domain" || visibility === "invited") {
      return { kind: "shared", remoteShared: true };
    }
    if (visibility !== "private") return { kind: "unknown" };
    const access = state?.access;
    if (access && (access.my_permission !== "owner" || access.grants.length > 0)) {
      return { kind: "shared" };
    }
    return { kind: "private" };
  } catch (error) {
    return learnedNothing(error) ? { kind: "unreachable" } : { kind: "unknown" };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", stop);
  }
}

/** Whether people other than the user read a note there. */
export const othersCanRead = (audience: NoteAudience): boolean => audience.kind !== "private";
