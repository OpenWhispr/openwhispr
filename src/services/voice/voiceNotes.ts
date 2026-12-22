import type { Message } from "../../components/chat/types";
import type { NoteScope } from "../tools/noteScope";
import type { VoiceHarnessNotes } from "./voiceToolPolicy";
import { withoutAttendeesFence } from "../../utils/noteAttendees";

// A spoken correction can refer to the preceding result even when the assistant
// only said "Done". The history deliberately omits note bodies and search results.
const NOTE_CORRECTION =
  /\b(?:add|append|change|update|edit|rename|rewrite|correct|replace|remove)\b[^.!?]*?\b(?:that|this|its|the) (?:note|title|summary)\b/iu;
const DIRECT_CORRECTION =
  /^(?:actually,? |please )?(?:make that|(?:change|move|rename|update) (?:it|that) to)\b/iu;

export async function previousVoiceNoteId(
  text: string,
  previous: Message | undefined,
  scope: NoteScope,
  dryRunNotes?: VoiceHarnessNotes
): Promise<number | undefined> {
  if (
    previous?.role !== "assistant" ||
    previous.turn?.status !== "complete" ||
    !(NOTE_CORRECTION.test(text) || DIRECT_CORRECTION.test(text.trim()))
  )
    return;
  const calls = previous.toolCalls?.filter(
    (call) =>
      isNoteLookupTool(call.name) || ["create_note", "update_note", "get_note"].includes(call.name)
  );
  if (!calls?.length) return;
  let candidate: Record<string, unknown> | undefined;
  for (const { metadata, status, failed } of calls) {
    if (status !== "completed" || failed || !metadata) return;
    if (Array.isArray(metadata) && metadata.length !== 1) return;
    const note = Array.isArray(metadata) ? metadata[0] : metadata;
    if (!note || (candidate && candidate.id !== note.id)) return;
    candidate = note;
  }
  if (typeof candidate?.title !== "string") return;
  const id = candidate.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
  if (candidate.dryRun === true)
    return dryRunNotes?.get(id)?.title === candidate.title ? id : undefined;
  const note = await window.electronAPI.getNote(id).catch(() => null);
  if (
    note?.id !== id ||
    note.deleted_at ||
    !scope.spaceIds.includes(note.space_id) ||
    withoutAttendeesFence(note.title) !== candidate.title
  )
    return;
  await scope.protectNotes?.([note]);
  return id;
}

export function isNoteLookupTool(name: string): boolean {
  return name === "search_notes" || name === "list_notes";
}

// Compare note identities, not query spelling, result order, or relevance scores.
// Two searches without a single new hit still allow a rephrased query after a miss.
export function trackVoiceNoteLookups() {
  const seen = new Set<string>();
  let stagnant = 0;
  return (data: string): boolean => {
    const before = seen.size;
    try {
      const value = JSON.parse(data);
      const notes = Array.isArray(value) ? value : value?.notes;
      if (Array.isArray(notes)) {
        for (const note of notes) {
          // Cloud-only hits lack local IDs.
          seen.add(JSON.stringify(note.id ?? [note.space, note.title, note.date]));
        }
      }
    } catch {
      // A failed lookup returns a display message rather than JSON.
    }
    stagnant = seen.size === before ? stagnant + 1 : 0;
    return stagnant >= 2;
  };
}
