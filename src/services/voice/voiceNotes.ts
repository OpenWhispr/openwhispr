import { findSentenceBoundaries } from "../../helpers/sentenceBoundaries.js";
import type { Message } from "../../components/chat/types";
import type { NoteScope } from "../tools/noteScope";
import { voiceToolKey, type VoiceHarnessNotes } from "./voiceToolPolicy";
import { withoutAttendeesFence } from "../../utils/noteAttendees";
import type { NoteItem } from "../../types/electron";

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// A small model can combine unrelated facts even within one note. Require
// the subject words missing from its title to occur in the same sentence.
function matchingPassages(content: string, required: string[], title: Set<string>): string {
  const matches: string[] = [];
  let matched = false;
  for (const line of content.split(/[\r\n]+|;\s+/)) {
    let start = 0;
    for (const end of [...findSentenceBoundaries(line), line.length]) {
      const sentence = line.slice(start, end).trim();
      start = end;
      if (!sentence) continue;
      // Preserve a correction ("It is now blue.") after a match, but never
      // use a second sentence to complete a partial subject.
      const continuation =
        matched &&
        /^(?:it|its|they|their|he|she|but|however|actually|correction)\b/i.test(sentence);
      const terms = new Set(words(sentence));
      const missing = required.filter((word) => !terms.has(word));
      matched = continuation || missing.length === 0;
      if (!matched && missing.every((word) => title.has(word))) {
        // A note about one building may say "The warehouse has a red roof."
        // Only fill gaps from the title if the sentence doesn't name another owner.
        const owner = /^(?:the|an?) (.+?) (?:has|had|owns|includes)\b/i.exec(sentence);
        matched = !owner || words(owner[1]).some((word) => required.includes(word));
      }
      if (matched) matches.push(sentence);
    }
  }
  return matches.join("\n");
}

export function selectSpokenNoteExcerpts(
  subject: string,
  excerpts: Pick<NoteItem, "id" | "title" | "content">[]
) {
  const required = words(subject.replace(/['’]s\b/gi, ""));
  return excerpts.flatMap((excerpt) => {
    const title = new Set(words(excerpt.title));
    if (required.every((word) => title.has(word))) return [excerpt];
    if (required.length === 1) return words(excerpt.content).includes(required[0]) ? [excerpt] : [];
    const content = matchingPassages(excerpt.content, required, title);
    return content ? [{ ...excerpt, content }] : [];
  });
}

// A spoken correction can refer to the preceding result even when the assistant
// only said "Done". The history deliberately omits note bodies and search results.
const NOTE_CORRECTION =
  /\b(?:add|append|change|update|edit|rename|rewrite|correct|replace|remove)\b[^.!?]*?\b(?:that|this|its|the) (?:note|title|summary)\b/iu;
const DIRECT_CORRECTION =
  /^(?:actually,? |please )?(?:make that|(?:change|move|rename|update) (?:it|that) to)\b/iu;

// Only pre-read a title when it is the sole destination of the edit.
export function isDirectTitleEdit(text: string): boolean {
  const request = text.trim().replace(/[.!?](?: keep everything else unchanged[.!?]?)?$/i, "");
  if (/\b(?:and|or|then|body|content|summary|transcript)\b|[.,;:!?&]/i.test(request)) return false;
  return /^(?:please )?(?:(?:add|append) .+ to (?:the end of )?(?:this|that) (?:note['’]s )?title|rename (?:this|that) note to .+)$/i.test(
    request
  );
}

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
    (call) => isVoiceNoteRead(call.name) || ["create_note", "update_note"].includes(call.name)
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

const REPORT_MISSING_TITLE =
  /[.!?] if there is no matching title,? (?:just )?(?:say ){1,2}so[.!?]?$/iu;

// Only start an unfiltered search for a self-contained topic or title.
// Leave filters, references and compound requests to the model.
export function directVoiceNoteQuery(text: string): string | undefined {
  const request = text
    .trim()
    .replace(/\s+/g, " ")
    .replace(
      /[.!?] (?:tell|give|show|read) me (?:just |only )?the (?:matching )?titles?[.!?]?$/iu,
      ""
    )
    .replace(REPORT_MISSING_TITLE, "")
    .replace(/[.!?]$/, "");
  const subject =
    /^(?:please )?(?:find|show|search for|look up)(?: me)? (?:(?:my|a|one|the) )?notes? (.+)$/iu.exec(
      request
    )?.[1] ?? /^(?:please )?search (?:my )?notes? (for the exact title .+)$/iu.exec(request)?.[1];
  if (!subject) return;
  const topic =
    /^(?:for|with) the exact title (.+)$/iu.exec(subject)?.[1] ??
    /^(?:about|on|titled|called|named) (.+)$/iu.exec(subject)?.[1] ??
    /^with (?:the words? )?(.+) in (?:the|its) title$/iu.exec(subject)?.[1];
  if (!topic) return;
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N}’'-]*(?: [\p{L}\p{N}’'-]+){0,6}$/u.test(topic) ||
    /\b(?:and|or|then|from|in|except|only|without|before|after|since|this|that|those|these|it|them|yesterday|today|last|my|our|folder|space|screen)\b/iu.test(
      topic
    )
  )
    return;
  return topic;
}

export function voiceTitleReplyMode(text: string): "match" | "missing" | undefined {
  const request = text.trim().replace(/\s+/g, " ");
  if (REPORT_MISSING_TITLE.test(request) || /\b(?:for|with) the exact title\b/i.test(request))
    return "missing";
  if (
    /\bwith (?:the words? )?[^.!?]+ in (?:the|its) title[.!?] (?:tell|give|read) me (?:just|only) the matching title[.!?]?$/i.test(
      request
    )
  )
    return "match";
}

export function isVoiceNoteRead(name: string): boolean {
  return isNoteLookupTool(name) || name === "get_note";
}

// A semantic hit can match only the body. Read a title verbatim only when
// the caller specifically asked for it and the title itself matches.
export function singleMatchingTitle(query: string, metadata: unknown): string | undefined {
  if (!Array.isArray(metadata) || metadata.length !== 1) return;
  const title = metadata[0]?.title;
  if (typeof title !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} '’.-]{0,99}$/u.test(title)) return;
  const phrase = words(query).join(" ");
  if (phrase && (" " + words(title).join(" ") + " ").includes(" " + phrase + " ")) return title;
}

export function isDirectNoteTool(tool: { name: string }): boolean {
  return tool.name === "search_notes" || tool.name === "get_note";
}

export function noteReadKey(name: string, args: string): string {
  try {
    return voiceToolKey([name, JSON.parse(args)]);
  } catch {
    return JSON.stringify([name, args]);
  }
}

export class VoiceNoteLookups {
  private readonly seen = new Set<string>();
  private stagnant = 0;

  get closed(): boolean {
    return this.stagnant >= 2;
  }

  // The model sees a whole batch at once. A repeated hit alongside a new source
  // is progress, even when the repeated hit arrived last.
  finishStep(results: string[]): void {
    if (!results.length) return;
    const before = this.seen.size;
    for (const data of results) {
      try {
        const value = JSON.parse(data);
        const notes = Array.isArray(value) ? value : value?.notes;
        if (!Array.isArray(notes)) continue;
        for (const note of notes) {
          // Cloud-only hits lack local IDs. Ignore rank and changing scores.
          this.seen.add(JSON.stringify(note.id ?? [note.space, note.title, note.date]));
        }
      } catch {
        // A failed lookup returns a display message rather than JSON.
      }
    }
    this.stagnant = this.seen.size === before ? this.stagnant + 1 : 0;
  }

  prompt(systemPrompt: string): string {
    if (this.closed)
      return (
        systemPrompt +
        "\n\nRepeated lookups returned no new notes. Use the matches already found if they clearly answer the request. Otherwise say you couldn't identify the note and invite a distinguishing detail in your spoken reply. Do not open a question card to report a miss, guess, or create a replacement."
      );
    if (this.seen.size)
      return (
        systemPrompt +
        "\n\nFor a request to find notes, answer now from clearly matching titles and previews. Only read a note for missing details or before editing. Search again only for a distinct missing source or to refine a miss. If several sources need reading, request them together."
      );
    return systemPrompt;
  }
}
