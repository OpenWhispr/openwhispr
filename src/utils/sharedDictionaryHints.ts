import type {
  SharedDictionarySnapshot,
  SharedDictionarySnapshotEntry,
} from "../types/sharedDictionary";
import {
  dictionaryWordKey,
  getKeytermDictionaryWords,
  getKeywordDictionaryWords,
  getLlmDictionaryWords,
} from "./snippets";
import { isTermLikeSharedWord } from "./dictionaryTermShape.js";

export { isTermLikeSharedWord };

export interface SharedHintWords {
  readonly space: readonly string[];
  readonly workspace: readonly string[];
  /**
   * Moved personal words (shared_at set) whose every copy in the active
   * workspace the member hid. The server keeps a moved word's personal fallback
   * while any readable workspace still applies it, so without this the
   * fallback would undo "Hide for me". Absent when there are none.
   */
  readonly suppressedPersonal?: readonly string[];
}

export interface ScopedSharedHintWords extends SharedHintWords {
  readonly accountId?: string;
}

// Shared by every "no shared words" answer, so frozen: a caller that pushed into
// it would leak words into every later fallback.
export const EMPTY_SHARED_HINTS: SharedHintWords = Object.freeze({
  space: Object.freeze([]),
  workspace: Object.freeze([]),
});

/**
 * The shared entries that apply to this member: live, readable (their list is
 * one of the member's scopes) and not hidden. Empty while sharing is paused or
 * before the first sync pass.
 */
export function selectAppliedSharedEntries(
  snapshot: SharedDictionarySnapshot
): SharedDictionarySnapshotEntry[] {
  if (snapshot.meta?.paused) return [];
  const hidden = new Set(snapshot.hiddenIds);
  return readableEntries(snapshot).filter((entry) => !hidden.has(entry.cloudId));
}

// Entries whose list is one of the member's scopes; none before the first sync.
function readableEntries(snapshot: SharedDictionarySnapshot): SharedDictionarySnapshotEntry[] {
  const { meta } = snapshot;
  if (!meta) return [];
  const readableSpaces = new Set<string>();
  let workspaceReadable = false;
  for (const scope of meta.scopes) {
    if (scope.space_id === null) workspaceReadable = true;
    else readableSpaces.add(scope.space_id);
  }
  return snapshot.entries.filter((entry) =>
    entry.spaceId === null ? workspaceReadable : readableSpaces.has(entry.spaceId)
  );
}

// Moved personal words the member hid every readable copy of. Paused sharing
// applies no copy, so a hidden one still suppresses its fallback then.
function selectSuppressedPersonal(
  snapshot: SharedDictionarySnapshot,
  movedPersonal: readonly string[]
): string[] {
  if (movedPersonal.length === 0) return [];
  const hidden = new Set(snapshot.hiddenIds);
  const hiddenKeys = new Set<string>();
  const applyingKeys = new Set(
    selectAppliedSharedEntries(snapshot).map((entry) => dictionaryWordKey(entry.word))
  );
  for (const entry of readableEntries(snapshot)) {
    if (hidden.has(entry.cloudId)) hiddenKeys.add(dictionaryWordKey(entry.word));
  }
  return movedPersonal.filter((word) => {
    const key = dictionaryWordKey(word);
    return hiddenKeys.has(key) && !applyingKeys.has(key);
  });
}

/**
 * Applied shared terms for the assistant, retaining every id for removals.
 * Only words that survive a prompt's caps count as already present on adds.
 */
export function selectAppliedSharedWords(
  snapshot: SharedDictionarySnapshot,
  settings?: Parameters<typeof getLlmDictionaryWords>[0]
): { id: string; word: string; reachesPrompt: boolean }[] {
  const promptSettings = {
    ...settings,
    sharedDictionaryHints: {
      ...selectSharedHintWords(snapshot),
      suppressedPersonal: settings?.sharedDictionaryHints?.suppressedPersonal,
    },
  };
  // Decoder prompts are a stricter subset of the keyword list, and keyterms
  // can skip overlong words.
  const promptKeys = new Set(
    [
      ...getKeytermDictionaryWords(promptSettings),
      ...getKeywordDictionaryWords(promptSettings),
      ...getLlmDictionaryWords(promptSettings, { includeTriggers: false }),
    ].map(dictionaryWordKey)
  );
  return selectAppliedSharedEntries(snapshot)
    .filter((entry) => isTermLikeSharedWord(entry.word))
    .map((entry) => ({
      id: entry.cloudId,
      word: entry.word.trim(),
      reachesPrompt: promptKeys.has(dictionaryWordKey(entry.word)),
    }));
}

/**
 * The shared words that may reach the STT prompt: applied, term-like entries.
 * Everything is empty while sharing is paused or before the first sync pass, so
 * the prompt never carries words the workspace has switched off.
 */
export function selectSharedHintWords(
  snapshot: SharedDictionarySnapshot,
  movedPersonal: readonly string[] = []
): SharedHintWords {
  const space: string[] = [];
  const workspace: string[] = [];
  for (const entry of selectAppliedSharedEntries(snapshot)) {
    if (!isTermLikeSharedWord(entry.word)) continue;
    const word = entry.word.trim();
    if (entry.spaceId === null) workspace.push(word);
    else space.push(word);
  }
  const suppressedPersonal = selectSuppressedPersonal(snapshot, movedPersonal);
  return suppressedPersonal.length > 0
    ? { space, workspace, suppressedPersonal }
    : { space, workspace };
}
