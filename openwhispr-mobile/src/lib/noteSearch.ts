import type { Note } from '@/data';
import type { NoteBodyView } from './notes/noteBodyTabs';
import { parseNoteTimestamp } from './parseNoteTimestamp';

export type NoteSearchFilter = 'all' | 'meetings' | 'notes' | 'folder';

export type NoteSearchGroup = {
  key: 'today' | 'week' | 'earlier';
  label: string;
  notes: Note[];
};

/** One run of text, marked when it is the searched-for words. */
export type HighlightPart = { text: string; match: boolean };

const EXCERPT_LEAD = 24;
const EXCERPT_LENGTH = 72;

/** Meetings are notes recorded as meetings; everything else counts as a note. */
export function filterSearchResults(results: Note[], filter: NoteSearchFilter): Note[] {
  if (filter === 'meetings') return results.filter((note) => note.noteType === 'meeting');
  if (filter === 'notes') return results.filter((note) => note.noteType !== 'meeting');
  return results;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Today, the six days before it, then everything older, newest first in each. */
export function groupSearchResults(results: Note[], now: Date = new Date()): NoteSearchGroup[] {
  const today = startOfDay(now);
  const weekStart = today - 6 * 86_400_000;
  const groups: NoteSearchGroup[] = [
    { key: 'today', label: 'Today', notes: [] },
    { key: 'week', label: 'This week', notes: [] },
    { key: 'earlier', label: 'Earlier', notes: [] },
  ];
  const sorted = [...results].sort(
    (a, b) => parseNoteTimestamp(b.updatedAt).getTime() - parseNoteTimestamp(a.updatedAt).getTime(),
  );
  for (const note of sorted) {
    const day = startOfDay(parseNoteTimestamp(note.updatedAt));
    const group = day >= today ? groups[0] : day >= weekStart ? groups[1] : groups[2];
    group.notes.push(note);
  }
  return groups.filter((group) => group.notes.length > 0);
}

/** When a result was last changed, as short as its group allows: "9:30 AM", "Mon", "Nov 2". */
export function searchResultTime(note: Note, group: NoteSearchGroup['key']): string {
  const date = parseNoteTimestamp(note.updatedAt);
  if (group === 'today') {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  if (group === 'week') return date.toLocaleDateString(undefined, { weekday: 'short' });
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Note bodies are Markdown; an excerpt reads better without the marks. */
function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/- \[[ xX]\] /g, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The part of a note's text around the first match, cut at word boundaries with "…" where it was
 * cut. Falls back to the start of the note when the match is only in its title.
 */
export function searchExcerpt(content: string, query: string): string {
  const text = plainText(content);
  if (!text) return '';
  const needle = query.trim().toLowerCase();
  const index = needle ? text.toLowerCase().indexOf(needle) : -1;
  let start = index > EXCERPT_LEAD ? index - EXCERPT_LEAD : 0;
  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space !== -1 && space < (index === -1 ? start + 12 : index)) start = space + 1;
  }
  let end = Math.min(text.length, Math.max(start + EXCERPT_LENGTH, index + needle.length));
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > Math.max(start, index + needle.length)) end = space;
  }
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * The excerpt a result shows and the part of the note it comes from: the note's own text first,
 * then its AI summary, then its transcript. A match in the title alone has no source and shows
 * the start of the note.
 */
export function searchMatch(
  note: Note,
  transcriptExcerpt: string | null,
  query: string,
): { source: NoteBodyView | null; excerpt: string } {
  const needle = query.trim().toLowerCase();
  const holds = (text: string | null): text is string =>
    !!text && text.toLowerCase().includes(needle);
  if (holds(note.content)) return { source: 'notes', excerpt: searchExcerpt(note.content, query) };
  if (holds(note.enhancedContent)) {
    return { source: 'enhanced', excerpt: searchExcerpt(note.enhancedContent, query) };
  }
  if (transcriptExcerpt) {
    return { source: 'transcript', excerpt: searchExcerpt(transcriptExcerpt, query) };
  }
  return { source: null, excerpt: searchExcerpt(note.content, query) };
}

/** Splits text into runs so every case-insensitive occurrence of the query can be marked. */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text, match: false }];
  const parts: HighlightPart[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (;;) {
    const index = lower.indexOf(needle, from);
    if (index === -1) break;
    if (index > from) parts.push({ text: text.slice(from, index), match: false });
    parts.push({ text: text.slice(index, index + needle.length), match: true });
    from = index + needle.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}
