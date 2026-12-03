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
  | { kind: "shared" }
  | { kind: "unknown" };

type AudienceNote = Pick<NoteItem, "is_shared" | "share_token" | "cloud_id"> & {
  left_team?: number | boolean | null;
};
type AudienceSpace = Pick<SpaceItem, "kind" | "name"> | undefined;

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

// A note pull omits sharing state. A link or access grant from another device
// can therefore be missing locally even after a successful sync.
export async function resolveNoteAudience(
  space: AudienceSpace,
  note: AudienceNote,
  getShareSettings: typeof NoteSharingService.getShareSettings
): Promise<NoteAudience> {
  const local = noteAudience(space, note);
  if (local.kind !== "private" || !note.cloud_id) return local;

  try {
    const { share, access } = await getShareSettings(note.cloud_id);
    if (!share?.visibility) return { kind: "unknown" };
    if (
      share.visibility !== "private" ||
      (access && (access.my_permission !== "owner" || access.grants.length > 0))
    ) {
      return { kind: "shared" };
    }
    return local;
  } catch {
    return { kind: "unknown" };
  }
}

/** Whether people other than the user read a note there. */
export const othersCanRead = (audience: NoteAudience): boolean => audience.kind !== "private";
