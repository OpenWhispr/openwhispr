import { dictionaryWordKey } from "../../../utils/dictionaryWordKey.js";
import { DICTIONARY_WORD_MAX_LENGTH } from "../../dragonImport.js";
import { createEmptyImportBundle } from "../types.js";

export const MAX_SNIPPET_TRIGGER_LENGTH = 100;
export const MAX_SNIPPET_REPLACEMENT_LENGTH = 4000;
export const MAX_FOLDER_NAME_LENGTH = 100;

const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Truncate a string to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (which would make `!str.isWellFormed()` fail sync).
 */
export function truncateSafe(value, maxChars) {
  const str = String(value ?? "");
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function foldSnippetKey(trigger) {
  return String(trigger ?? "")
    .trim()
    .normalize("NFC")
    .replace(/İ/g, "i")
    .toLowerCase();
}

/**
 * Whether a correction string looks like a genuine dictionary term (short, no
 * newlines/URLs/emails) rather than a long sentence snippet expansion.
 */
export function isLikelyDictionaryTerm(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || trimmed.length > DICTIONARY_WORD_MAX_LENGTH) return false;
  if (/[\r\n]/.test(trimmed) || /https?:\/\/|@/i.test(trimmed)) return false;
  return trimmed.split(/\s+/).length <= 4;
}

/**
 * Validate and deduplicate imported dictionary words against OpenWhispr's
 * Postgres sync limits (max 100 chars, no control chars, Unicode-aware dedup).
 */
export function sanitizeDictionaryWords(rawWords) {
  const byKey = new Map();
  let duplicatesInSource = 0;
  let tooLong = 0;
  let unreadable = 0;

  for (const raw of rawWords ?? []) {
    const word = String(raw ?? "").trim();
    if (!word) continue;
    if (CONTROL_CHARACTER.test(word) || !word.isWellFormed()) {
      unreadable += 1;
      continue;
    }
    if (word.length > DICTIONARY_WORD_MAX_LENGTH) {
      tooLong += 1;
      continue;
    }
    const key = dictionaryWordKey(word);
    if (!key) continue;
    if (byKey.has(key)) {
      duplicatesInSource += 1;
      continue;
    }
    byKey.set(key, word);
  }

  return { words: [...byKey.values()], duplicatesInSource, tooLong, unreadable };
}

/**
 * Validate and deduplicate imported snippets against OpenWhispr's limits.
 */
export function sanitizeSnippets(rawSnippets) {
  const byKey = new Map();
  let duplicatesInSource = 0;
  let tooLong = 0;
  let invalid = 0;

  for (const raw of rawSnippets ?? []) {
    if (!raw || typeof raw !== "object") {
      invalid += 1;
      continue;
    }
    const trigger = String(raw.trigger ?? "").trim();
    const replacement = String(raw.replacement ?? "").trim();
    if (!trigger || !replacement) {
      invalid += 1;
      continue;
    }
    if (
      !trigger.isWellFormed() ||
      !replacement.isWellFormed() ||
      CONTROL_CHARACTER.test(trigger) ||
      replacement.includes("\0")
    ) {
      invalid += 1;
      continue;
    }
    if (trigger.length > MAX_SNIPPET_TRIGGER_LENGTH) {
      tooLong += 1;
      continue;
    }
    const clampedReplacement = truncateSafe(replacement, MAX_SNIPPET_REPLACEMENT_LENGTH);
    const key = foldSnippetKey(trigger);
    if (!key) {
      invalid += 1;
      continue;
    }
    if (byKey.has(key)) {
      duplicatesInSource += 1;
      continue;
    }
    byKey.set(key, { trigger, replacement: clampedReplacement });
  }

  return { snippets: [...byKey.values()], duplicatesInSource, tooLong, invalid };
}

/**
 * Map an arbitrary nested folder path onto OpenWhispr's 2-level folder cap
 * (root folder + at most 1 subfolder level). Deeper segments are joined with " / ".
 */
export function flattenFolderPath(segments, rootFolderName) {
  const cleanRoot = truncateSafe(
    String(rootFolderName ?? "Imported").trim(),
    MAX_FOLDER_NAME_LENGTH
  ).trim();
  const cleaned = (segments ?? []).map((segment) => String(segment ?? "").trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { folderName: cleanRoot || "Imported", subfolderName: null };
  }
  const joined = truncateSafe(cleaned.join(" / "), MAX_FOLDER_NAME_LENGTH).trim();
  return { folderName: cleanRoot || "Imported", subfolderName: joined || null };
}

export function normalizeSnippetKey(trigger) {
  return foldSnippetKey(trigger);
}

/**
 * Shared bundle merger used by all multi-file importers. Deduplicates every
 * entity slice and preserves all warnings.
 */
export function mergeImportBundles(sourceId, bundles, folderName) {
  const merged = createEmptyImportBundle(sourceId, folderName ? { folderName } : {});
  const rawWords = [];
  const rawSnippets = [];
  const seenTx = new Set();
  const seenNotes = new Set();
  const seenRules = new Set();
  const seenTransforms = new Set();

  for (const b of bundles) {
    if (!b) continue;
    rawWords.push(...(b.dictionary ?? []));
    rawSnippets.push(...(b.snippets ?? []));
    merged.warnings.push(...(b.warnings ?? []));

    for (const tx of b.transcriptions ?? []) {
      if (!seenTx.has(tx.clientTranscriptionId)) {
        seenTx.add(tx.clientTranscriptionId);
        merged.transcriptions.push(tx);
      }
    }
    for (const note of b.notes ?? []) {
      if (!seenNotes.has(note.clientNoteId)) {
        seenNotes.add(note.clientNoteId);
        merged.notes.push(note);
      }
    }
    for (const rule of b.appRules ?? []) {
      if (!seenRules.has(rule.id)) {
        seenRules.add(rule.id);
        merged.appRules.push(rule);
      }
    }
    for (const tr of b.customTransforms ?? []) {
      if (!seenTransforms.has(tr.id)) {
        seenTransforms.add(tr.id);
        merged.customTransforms.push(tr);
      }
    }
  }

  merged.dictionary = sanitizeDictionaryWords(rawWords).words;
  merged.snippets = sanitizeSnippets(rawSnippets).snippets;
  return merged;
}
