import { dictionaryWordKey } from "./dictionaryWordKey.js";
export { dictionaryWordKey } from "./dictionaryWordKey.js";
import type { SharedHintWords } from "./sharedDictionaryHints";

export interface Snippet {
  trigger: string;
  replacement: string;
}

// Mirrors the cap database.js enforces when it stores snippets.
export const MAX_SNIPPET_TRIGGER_LENGTH = 100;

interface SnippetMatcher {
  regex: RegExp;
  replacements: Map<string, string>;
}

export interface SnippetTriggerRange {
  /** Index of the trigger's first character. */
  start: number;
  /** Index one past the trigger's last character. */
  end: number;
}

let cachedSnippets: Snippet[] | null = null;
let cachedMatcher: SnippetMatcher | null = null;

// The regex /i flag can't case-fold Turkish İ (U+0130) or dotless ı
// (U+0131), and İ's toLowerCase() form is two code units ("i" + U+0307), so
// triggers like "İmza" never matched. Folding İ to a plain "i" gives Map
// keys a canonical form, and matching İ/ı explicitly in the pattern lets the
// regex find them in the transcript.
export function foldCapitalIDot(value: string): string {
  return value.replace(/İ/g, "i");
}

function buildMatcher(snippets: Snippet[]): SnippetMatcher | null {
  const replacements = new Map<string, string>();
  for (const { trigger, replacement } of snippets) {
    const folded = foldCapitalIDot(trigger.trim().normalize("NFC"));
    const key = folded.toLowerCase();
    if (!key) continue;
    replacements.set(key, replacement);
    // An uppercase I in the trigger may mean Turkish ı as well as English i,
    // so register both readings; an explicit trigger wins over a variant.
    const dotlessKey = folded.replace(/I/g, "ı").toLowerCase();
    if (!replacements.has(dotlessKey)) replacements.set(dotlessKey, replacement);
  }
  if (replacements.size === 0) return null;

  // Longest-first so "investor ask" wins over a shorter "ask" trigger.
  const escaped = [...replacements.keys()]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .map((t) => t.replace(/i/g, "[iİ]").replace(/ı/g, "[ıI]"));
  // Unicode-aware word boundaries — triggers never match inside a word.
  const regex = new RegExp(
    `(?<=^|[\\s\\p{P}\\p{S}])(?:${escaped.join("|")})(?=$|[\\s\\p{P}\\p{S}])`,
    "giu"
  );
  return { regex, replacements };
}

// Memoized against the snippets array reference (the settings store replaces
// the array on every change).
function getMatcher(snippets?: Snippet[] | null): SnippetMatcher | null {
  if (!Array.isArray(snippets) || snippets.length === 0) return null;
  if (snippets !== cachedSnippets) {
    cachedSnippets = snippets;
    cachedMatcher = buildMatcher(snippets);
  }
  return cachedMatcher;
}

// The pattern case-folds the Unicode way (/iu) while the keys are toLowerCase'd,
// so a match is not proof of a replacement: "[ıI]mza" matches a plain "imza",
// which is no key at all. Both callers resolve through here, so a reported range
// always means an expansion — wake-word suppression depends on it.
function resolveTriggerKey(match: string, replacements: Map<string, string>): string {
  const folded = foldCapitalIDot(match);
  const key = folded.toLowerCase();
  // An uppercase I can be capital dotless ı as well as English i.
  return replacements.has(key) ? key : folded.replace(/I/g, "ı").toLowerCase();
}

function resolveReplacement(match: string, replacements: Map<string, string>): string | undefined {
  return replacements.get(resolveTriggerKey(match, replacements));
}

/**
 * Character ranges of every trigger occurrence, matched against `text` exactly
 * as given so the offsets index that same string. Wake-word detection uses
 * these to ignore an agent name that only appears because it opens a trigger
 * the user chose, such as "openwhispr review" (see `agentDetection`).
 */
export function findSnippetTriggerRanges(
  text: string,
  snippets?: Snippet[] | null
): SnippetTriggerRange[] {
  if (!text) return [];
  const matcher = getMatcher(snippets);
  if (!matcher) return [];
  return [...text.matchAll(matcher.regex)]
    .filter((match) => resolveReplacement(match[0], matcher.replacements) !== undefined)
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
}

/** Variable names a snippet replacement may hold as `{{name}}`. */
export const SNIPPET_VARIABLE_NAMES = [
  "clipboard",
  "date",
  "date_iso",
  "date_long",
  "time",
  "datetime",
  "weekday",
  "timezone",
  "name",
  "first_name",
  "email",
  "locale",
] as const;

export type SnippetVariableName = (typeof SNIPPET_VARIABLE_NAMES)[number];
export type SnippetVariableCategory = "context" | "datetime" | "profile";

export interface SnippetVariableDefinition {
  name: SnippetVariableName;
  category: SnippetVariableCategory;
}

/** Variables shown in the snippet picker. Legacy `locale` still resolves silently. */
export const SNIPPET_PICKER_VARIABLES: readonly SnippetVariableDefinition[] = [
  { name: "clipboard", category: "context" },
  { name: "date", category: "datetime" },
  { name: "date_iso", category: "datetime" },
  { name: "date_long", category: "datetime" },
  { name: "time", category: "datetime" },
  { name: "datetime", category: "datetime" },
  { name: "weekday", category: "datetime" },
  { name: "timezone", category: "datetime" },
  { name: "name", category: "profile" },
  { name: "first_name", category: "profile" },
  { name: "email", category: "profile" },
];

const KNOWN_VARIABLE_SET = new Set<string>(SNIPPET_VARIABLE_NAMES);
const VARIABLE_PATTERN = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;

export interface SnippetVariableContext {
  now?: Date;
  /** BCP 47 locale the date and time are written in; see `snippetLocale`. */
  locale?: string;
  /** Plain text currently on the clipboard; fills `{{clipboard}}` when supplied. */
  clipboard?: string;
  /** Signed-in user's display name; fills `{{name}}` and `{{first_name}}` when non-empty. */
  userName?: string;
  /** Signed-in user's email address; fills `{{email}}` when non-empty. */
  userEmail?: string;
}

function runtimeLocale(): string | undefined {
  return typeof navigator !== "undefined" ? navigator.language : undefined;
}

/**
 * The locale snippet dates are written in. The app's UI language decides it;
 * the runtime locale (Chromium's, from the OS) only adds its region when the
 * UI language names none and both share a language, so an English UI on a
 * British system writes 18/11/2026 rather than 11/18/2026.
 */
export function snippetLocale(
  uiLanguage?: string | null,
  runtime: string | undefined = runtimeLocale()
): string {
  const fallback = runtime || "en";
  if (!uiLanguage) return fallback;
  if (uiLanguage.includes("-")) return uiLanguage;
  const runtimeLanguage = fallback.split("-")[0].toLowerCase();
  return runtimeLanguage === uiLanguage.toLowerCase() ? fallback : uiLanguage;
}

function formatIsoDate(now: Date): string {
  const year = String(now.getFullYear()).padStart(4, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function snippetVariableValues(
  now: Date,
  locale: string,
  context: SnippetVariableContext
): Map<string, string> {
  const format = (options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat(locale, options).format(now);
  const shortTime = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  // timeStyle knows whether a locale pads the hour (en-US 9:05 AM, de 09:05,
  // ja 9:05) but can't be combined with date fields, so datetime copies it
  // from how it writes 9 o'clock.
  const hourPadded =
    shortTime.formatToParts(new Date(2000, 0, 1, 9)).find((part) => part.type === "hour")?.value
      .length === 2;
  const dateParts = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
  const timezone = new Intl.DateTimeFormat(locale, { timeZoneName: "short" })
    .formatToParts(now)
    .find((part) => part.type === "timeZoneName")?.value;

  const values = new Map<string, string>([
    ["date", format(dateParts)],
    ["date_iso", formatIsoDate(now)],
    ["date_long", format({ dateStyle: "long" })],
    ["time", shortTime.format(now)],
    [
      "datetime",
      format({ ...dateParts, hour: hourPadded ? "2-digit" : "numeric", minute: "2-digit" }),
    ],
    ["weekday", format({ weekday: "long" })],
    ["locale", locale],
  ]);

  if (timezone) values.set("timezone", timezone);
  if (context.clipboard !== undefined) values.set("clipboard", context.clipboard);

  const trimmedName = context.userName?.trim();
  if (trimmedName) {
    values.set("name", trimmedName);
    values.set("first_name", trimmedName.split(/\s+/)[0]);
  }
  const trimmedEmail = context.userEmail?.trim();
  if (trimmedEmail) {
    values.set("email", trimmedEmail);
  }

  return values;
}

/** Extract all known snippet variable names referenced in a template string. */
export function findTemplateVariables(text: string): Set<SnippetVariableName> {
  const found = new Set<SnippetVariableName>();
  if (!text || !text.includes("{{")) return found;
  for (const match of text.matchAll(VARIABLE_PATTERN)) {
    const name = match[1];
    if (KNOWN_VARIABLE_SET.has(name)) {
      found.add(name as SnippetVariableName);
    }
  }
  return found;
}

/**
 * Find known snippet variables referenced by snippets that will actually match
 * in `text`, so callers only fetch async runtime inputs (like clipboard) when needed.
 */
export function findReferencedSnippetVariables(
  text: string,
  snippets?: Snippet[] | null
): Set<SnippetVariableName> {
  const found = new Set<SnippetVariableName>();
  if (!text) return found;
  const matcher = getMatcher(snippets);
  if (!matcher) return found;
  for (const match of text.normalize("NFC").matchAll(matcher.regex)) {
    const replacement = resolveReplacement(match[0], matcher.replacements);
    if (!replacement) continue;
    for (const name of findTemplateVariables(replacement)) {
      found.add(name);
    }
  }
  return found;
}

/**
 * Fill known `{{name}}` variables in a snippet's saved text. Unknown names, or
 * context-dependent variables whose value wasn't supplied, stay as typed.
 */
export function resolveSnippetVariables(
  text: string,
  context: SnippetVariableContext = {}
): string {
  if (!text.includes("{{")) return text;
  const now = context.now ?? new Date();
  const locale = context.locale ?? snippetLocale();
  let values: Map<string, string> | undefined;
  return text.replace(VARIABLE_PATTERN, (placeholder, name: string) => {
    values ??= snippetVariableValues(now, locale, context);
    return values.get(name) ?? placeholder;
  });
}

// Speech models end every utterance with a full stop, even a lone trigger. "?"
// and "!" (and ellipses) carry meaning, so they are kept.
const TRAILING_FULL_STOP = /[.。．｡︒।۔]$/u;

/**
 * The trigger when it is all that was dictated, without the full stop the speech
 * model added; null when anything else was said. An email address or URL
 * dictated on its own must then land exactly as saved (#3494).
 */
export function standaloneSnippetTrigger(text: string, snippets?: Snippet[] | null): string | null {
  if (!text) return null;
  const matcher = getMatcher(snippets);
  if (!matcher) return null;
  const spoken = text.trim().normalize("NFC");
  if (!spoken) return null;
  // A trigger may itself end in a full stop, so the text is tried as given first.
  if (resolveReplacement(spoken, matcher.replacements) !== undefined) return spoken;
  const withoutStop = spoken.replace(TRAILING_FULL_STOP, "").trimEnd();
  if (
    withoutStop &&
    withoutStop !== spoken &&
    resolveReplacement(withoutStop, matcher.replacements) !== undefined
  ) {
    return withoutStop;
  }
  return null;
}

/**
 * Replace every spoken trigger with its saved text in a single pass, filling
 * variables in that saved text only: a `{{date}}` the user dictated, or the
 * cleanup model wrote, is not a snippet's and stays as it is.
 */
export function expandSnippets(
  text: string,
  snippets?: Snippet[] | null,
  context: SnippetVariableContext = {}
): string {
  if (!text) return text;
  const matcher = getMatcher(snippets);
  if (!matcher) return text;
  const { regex, replacements } = matcher;
  // One clock for every replacement, so two stamps in one dictation agree.
  const variables: SnippetVariableContext = {
    ...context,
    now: context.now ?? new Date(),
    locale: context.locale ?? snippetLocale(),
  };
  // NFC so a decomposed "I" + U+0307 in the transcript recombines into İ.
  return text.normalize("NFC").replace(regex, (match) => {
    const replacement = resolveReplacement(match, replacements);
    return replacement === undefined ? match : resolveSnippetVariables(replacement, variables);
  });
}

export const SHARED_WORD_SEGMENTER = new Intl.Segmenter("und", { granularity: "word" });
const CJK_OR_HANGUL_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_WITH_MARKS_RE = /\p{Script=Latin}\p{M}*/gu;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const LEADING_SIGIL_RE = /^([@/#$])/;
const TRAILING_SIGIL_RE = /([+#]+)$/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const MAX_FUZZY_TARGET_CHARS = 64;
const levenshteinRow = new Int32Array(MAX_FUZZY_TARGET_CHARS + 1);

// Strips Latin diacritics and folds Turkish İ/ı and German ß/ẞ without
// decomposing Japanese dakuten/handakuten, Korean Hangul syllables, or
// Indic/Thai dependent vowel signs.
function foldLexicalText(text: string): string {
  return foldCapitalIDot(text.normalize("NFKC"))
    .toLowerCase()
    .replace(/ı/g, "i")
    .replace(/ß/g, "ss")
    .replace(LATIN_WITH_MARKS_RE, (run) => run.normalize("NFD").replace(COMBINING_MARKS_RE, ""));
}

function lexicalWords(text: string): string[] {
  const normalized = foldLexicalText(text).replace(/['’]/gu, "").replace(/\p{P}/gu, " ");
  return Array.from(SHARED_WORD_SEGMENTER.segment(normalized))
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);
}

// Banded Levenshtein distance with early exit once every cell in a row exceeds
// `maxEdits`. Uses a single reusable Int32Array so hot loops allocate nothing.
function boundedLevenshtein(a: string, b: string, maxEdits: number): number {
  if (a === b) return 0;
  if (a.length > b.length) [a, b] = [b, a];
  if (b.length - a.length > maxEdits) return maxEdits + 1;
  if (a.length === 0) return b.length;

  for (let i = 0; i <= a.length; i++) levenshteinRow[i] = i;
  for (let j = 1; j <= b.length; j++) {
    let diag = levenshteinRow[0];
    levenshteinRow[0] = j;
    let rowMin = j;
    const bj = b.charCodeAt(j - 1);
    for (let i = 1; i <= a.length; i++) {
      const nextDiag = levenshteinRow[i];
      const cost = a.charCodeAt(i - 1) === bj ? 0 : 1;
      const value = Math.min(levenshteinRow[i] + 1, levenshteinRow[i - 1] + 1, diag + cost);
      levenshteinRow[i] = value;
      if (value < rowMin) rowMin = value;
      diag = nextDiag;
    }
    if (rowMin > maxEdits) return maxEdits + 1;
  }
  return levenshteinRow[a.length];
}

function findUnconsumedBoundedLiteral(
  foldedSource: string,
  needle: string,
  sigilConsumed: Uint8Array,
  markConsumed: boolean,
  hasLeadingSigil: boolean,
  hasTrailingSigil: boolean
): boolean {
  if (!needle) return false;
  let from = 0;
  while (from <= foldedSource.length - needle.length) {
    const idx = foldedSource.indexOf(needle, from);
    if (idx === -1) return false;
    from = idx + 1;
    const end = idx + needle.length;
    if (hasLeadingSigil && idx > 0 && WORD_CHAR_RE.test(foldedSource[idx - 1])) continue;
    if (hasTrailingSigil && end < foldedSource.length) {
      const nextCh = foldedSource[end];
      if (WORD_CHAR_RE.test(nextCh) || nextCh === "+" || nextCh === "#") continue;
    }
    if (markConsumed) {
      let overlap = false;
      for (let i = idx; i < end; i++) {
        if (sigilConsumed[i]) {
          overlap = true;
          break;
        }
      }
      if (overlap) continue;
      for (let i = idx; i < end; i++) sigilConsumed[i] = 1;
    }
    return true;
  }
  return false;
}

function spokenSigilExpansion(trimmedTarget: string): string | null {
  if (trimmedTarget.endsWith("++")) {
    const base = trimmedTarget.slice(0, -2).trim();
    if (base) return `${base} plus plus`;
  } else if (trimmedTarget.endsWith("#")) {
    const base = trimmedTarget.slice(0, -1).trim();
    if (base) return `${base} sharp`;
  }
  return null;
}

export interface LexicalMatcher {
  /** Whether `targetPhrase` has a verbatim or close STT-spelling match in the source text. */
  hasMatch(targetPhrase: string): boolean;
  /**
   * Like `hasMatch`, but marks the matched span as consumed so repeated
   * hallucinations cannot double-ground against the same spoken span.
   */
  consumeMatch(targetPhrase: string): boolean;
}

/**
 * Pre-tokenizes `sourceText` once for repeated lexical grounding checks
 * (avoiding repeated Intl.Segmenter passes on long dictations).
 */
export function createLexicalMatcher(sourceText: string): LexicalMatcher {
  const foldedSource = foldLexicalText(sourceText);
  const sourceWords = lexicalWords(sourceText);
  const wordStarts = new Int32Array(sourceWords.length);
  const wordEnds = new Int32Array(sourceWords.length);
  let totalCompactChars = 0;
  for (let i = 0; i < sourceWords.length; i++) {
    wordStarts[i] = totalCompactChars;
    totalCompactChars += sourceWords[i].length;
    wordEnds[i] = totalCompactChars;
  }
  const sourceCompact = sourceWords.join("");
  const compactConsumed = new Uint8Array(sourceCompact.length);
  const sigilConsumed = new Uint8Array(foldedSource.length);

  const isCompactRangeConsumed = (start: number, end: number): boolean => {
    for (let i = start; i < end; i++) {
      if (compactConsumed[i]) return true;
    }
    return false;
  };

  const markCompactRangeConsumed = (start: number, end: number): void => {
    for (let i = start; i < end; i++) compactConsumed[i] = 1;
  };

  const findAndOptionallyConsume = (
    targetPhrase: string,
    markConsumed: boolean,
    allowFuzzyMatch = true
  ): boolean => {
    const trimmed = targetPhrase.trim();
    if (!trimmed || !foldedSource) return false;

    const leadingSigil = LEADING_SIGIL_RE.test(trimmed);
    const trailingSigil = TRAILING_SIGIL_RE.test(trimmed);
    const targetWords = lexicalWords(trimmed);
    const targetJoined = targetWords.join("");

    // Pure-symbol terms (e.g. "###", "👍") or sigil-attached terms ("@alice",
    // "/review", "C++", "C#") require an explicit bounded literal match (or
    // standard spoken expansion like "c plus plus" / "c sharp").
    if (!targetJoined) {
      return findUnconsumedBoundedLiteral(
        foldedSource,
        foldLexicalText(trimmed),
        sigilConsumed,
        markConsumed,
        false,
        false
      );
    }
    if (leadingSigil || trailingSigil) {
      if (
        findUnconsumedBoundedLiteral(
          foldedSource,
          foldLexicalText(trimmed),
          sigilConsumed,
          markConsumed,
          leadingSigil,
          trailingSigil
        )
      ) {
        return true;
      }
      const spokenForm = spokenSigilExpansion(trimmed);
      if (spokenForm) {
        return findAndOptionallyConsume(spokenForm, markConsumed, false);
      }
      return false;
    }

    if (sourceWords.length === 0) return false;

    // CJK/Hangul scripts have no spaces and Intl.Segmenter("und") can split
    // compounds or attached Korean particles differently from the target term.
    // Scan from 0 against `compactConsumed` so out-of-order matches work and
    // consumed spans can never be re-matched by the word loop below.
    if (CJK_OR_HANGUL_RE.test(targetJoined)) {
      let from = 0;
      while (from <= sourceCompact.length - targetJoined.length) {
        const idx = sourceCompact.indexOf(targetJoined, from);
        if (idx === -1) break;
        from = idx + 1;
        const end = idx + targetJoined.length;
        if (markConsumed && isCompactRangeConsumed(idx, end)) continue;
        if (markConsumed) markCompactRangeConsumed(idx, end);
        return true;
      }
    }

    const maxWindow = Math.min(
      sourceWords.length,
      targetWords.length === 1
        ? Math.min(5, Math.max(3, targetJoined.length))
        : targetWords.length + 2
    );
    const fuzzyMinWindow = Math.max(1, targetWords.length - 1);
    const allowFuzzy =
      allowFuzzyMatch &&
      !CJK_OR_HANGUL_RE.test(targetJoined) &&
      targetJoined.length >= 5 &&
      targetJoined.length <= MAX_FUZZY_TARGET_CHARS;

    for (let start = 0; start < sourceWords.length; start++) {
      if (markConsumed && isCompactRangeConsumed(wordStarts[start], wordEnds[start])) continue;
      let joined = "";
      const endLimit = Math.min(sourceWords.length, start + maxWindow);
      for (let end = start; end < endLimit; end++) {
        if (markConsumed && isCompactRangeConsumed(wordStarts[end], wordEnds[end])) break;
        joined += sourceWords[end];
        const windowLen = end - start + 1;
        const isExact =
          joined === targetJoined ||
          (targetJoined.length >= 2 &&
            windowLen === targetWords.length &&
            joined === `${targetJoined}s`);
        if (isExact) {
          if (markConsumed) markCompactRangeConsumed(wordStarts[start], wordEnds[end]);
          return true;
        }
        if (!allowFuzzy || windowLen < fuzzyMinWindow) continue;
        if (joined.length > MAX_FUZZY_TARGET_CHARS) continue;
        const minLen = Math.min(joined.length, targetJoined.length);
        const maxEdits = Math.floor(minLen * 0.25);
        if (maxEdits < 1 || Math.abs(joined.length - targetJoined.length) > maxEdits) continue;
        if (boundedLevenshtein(joined, targetJoined, maxEdits) <= maxEdits) {
          if (markConsumed) markCompactRangeConsumed(wordStarts[start], wordEnds[end]);
          return true;
        }
      }
    }
    return false;
  };

  return {
    hasMatch: (targetPhrase: string) => findAndOptionallyConsume(targetPhrase, false),
    consumeMatch: (targetPhrase: string) => findAndOptionallyConsume(targetPhrase, true),
  };
}

// Whether `sourceText` contains a verbatim or close STT-spelling match for
// `targetPhrase` (e.g. "open whisper" -> "OpenWhispr", "my calandly" -> "my Calendly").
export function hasPlausibleLexicalMatch(sourceText: string, targetPhrase: string): boolean {
  return createLexicalMatcher(sourceText).hasMatch(targetPhrase);
}

interface MatchedSnippetOccurrence {
  match: string;
  replacement: string;
  start: number;
  end: number;
}

function collectSnippetMatches(
  text: string,
  matcher: SnippetMatcher
): { normalized: string; items: MatchedSnippetOccurrence[] } {
  const normalized = (typeof text === "string" ? text : "").normalize("NFC");
  const items: MatchedSnippetOccurrence[] = [];
  for (const found of normalized.matchAll(matcher.regex)) {
    const replacement = resolveReplacement(found[0], matcher.replacements);
    if (replacement === undefined) continue;
    items.push({
      match: found[0],
      replacement,
      start: found.index,
      end: found.index + found[0].length,
    });
  }
  return { normalized, items };
}

/**
 * Distinct snippet trigger phrases that already match inside `text`.
 * Passed on-demand to cleanup so Tone & Style or UK/US spelling rules do not
 * rewrite an embedded spoken trigger (e.g. "my sig" -> "my signature"), while
 * keeping unspoken triggers completely out of LLM system prompts.
 */
export function matchedSnippetTriggers(text: string, snippets?: Snippet[] | null): string[] {
  if (!text) return [];
  const matcher = getMatcher(snippets);
  if (!matcher) return [];
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const item of collectSnippetMatches(text, matcher).items) {
    const key = dictionaryWordKey(item.match);
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(item.match);
  }
  return matched;
}

// Cleanup can change the surrounding prose and casing, but it must preserve
// the saved text each spoken trigger will insert, in order and with repeats.
export function preservesSnippetExpansions(
  spoken: string,
  rewritten: string,
  snippets?: Snippet[] | null
): boolean {
  const matcher = getMatcher(snippets);
  if (!matcher) return true;
  const original = collectSnippetMatches(spoken, matcher).items;
  const candidate = collectSnippetMatches(rewritten, matcher).items;
  return (
    original.length === candidate.length &&
    original.every((item, index) => item.replacement === candidate[index].replacement)
  );
}

const HESITATION_RE = /(?<![\p{L}\p{N}'’])(?:u+[hm]+|erm?|a+h+|h+m+|mm+)(?![\p{L}\p{N}'’])[,.]?/giu;

function findStrictWholeWordSubsequence(
  haystack: string,
  needle: string
): { hWords: string[]; start: number; length: number } | null {
  const hWords = lexicalWords(haystack);
  const nWords = lexicalWords(needle);
  if (nWords.length === 0 || nWords.length >= hWords.length) return null;
  for (let i = 0; i <= hWords.length - nWords.length; i++) {
    if (nWords.every((w, j) => hWords[i + j] === w)) {
      return { hWords, start: i, length: nWords.length };
    }
  }
  return null;
}

/**
 * Ensures cleanup never injects an unspoken snippet trigger while allowing
 * normal dictation edits that drop false starts or stutters (e.g. "my email uh
 * i mean my work email" -> "my work email", "my sig my sig" -> "my sig") or
 * repair a misheard trigger (e.g. "open whisper review" -> "OpenWhispr review").
 * Each newly-introduced trigger must consume its own unmasked spoken span
 * outside already-matched triggers.
 */
export function hasOnlyGroundedSnippetExpansions(
  spoken: string,
  rewritten: string,
  snippets?: Snippet[] | null
): boolean {
  const matcher = getMatcher(snippets);
  if (!matcher) return true;

  const original = collectSnippetMatches(spoken, matcher);
  const candidate = collectSnippetMatches(rewritten, matcher);
  if (candidate.items.length === 0) return true;

  const usedOriginal = new Uint8Array(original.items.length);
  const matchedCandidate = new Uint8Array(candidate.items.length);
  const upgradedExtraWords: Array<{
    originalIdx: number;
    leftExtra: string;
    rightExtra: string;
  }> = [];

  // Pass 1: match candidate triggers against spoken triggers with the same
  // replacement (preferring in-order matches so skipped false starts don't
  // block later triggers, falling back to any unused occurrence).
  let nextOriginalIdx = 0;
  for (let c = 0; c < candidate.items.length; c++) {
    const rep = candidate.items[c].replacement;
    let foundIdx = -1;
    for (let o = nextOriginalIdx; o < original.items.length; o++) {
      if (!usedOriginal[o] && original.items[o].replacement === rep) {
        foundIdx = o;
        break;
      }
    }
    if (foundIdx === -1) {
      for (let o = 0; o < nextOriginalIdx; o++) {
        if (!usedOriginal[o] && original.items[o].replacement === rep) {
          foundIdx = o;
          break;
        }
      }
    }
    if (foundIdx !== -1) {
      usedOriginal[foundIdx] = 1;
      matchedCandidate[c] = 1;
      if (foundIdx >= nextOriginalIdx) nextOriginalIdx = foundIdx + 1;
    }
  }

  // Pass 2: allow an unused shorter spoken trigger (e.g. "review") to upgrade
  // to a strictly longer overlapping trigger (e.g. "OpenWhispr review") when
  // its surrounding spoken window lexically grounds the full longer trigger.
  const newlyIntroduced: string[] = [];
  for (let c = 0; c < candidate.items.length; c++) {
    if (matchedCandidate[c]) continue;
    const item = candidate.items[c];
    let upgraded = false;
    for (let o = 0; o < original.items.length; o++) {
      if (usedOriginal[o]) continue;
      const upgradeSubseq = findStrictWholeWordSubsequence(item.match, original.items[o].match);
      if (!upgradeSubseq) continue;
      const leftBound = o > 0 ? original.items[o - 1].end : 0;
      const rightBound =
        o + 1 < original.items.length ? original.items[o + 1].start : original.normalized.length;
      const windowText = original.normalized.slice(leftBound, rightBound);
      if (!hasPlausibleLexicalMatch(windowText, item.match)) continue;
      const leftExtra = upgradeSubseq.hWords.slice(0, upgradeSubseq.start).join(" ");
      const rightExtra = upgradeSubseq.hWords
        .slice(upgradeSubseq.start + upgradeSubseq.length)
        .join(" ");
      if (leftExtra || rightExtra) {
        upgradedExtraWords.push({ originalIdx: o, leftExtra, rightExtra });
      }
      usedOriginal[o] = 1;
      matchedCandidate[c] = 1;
      upgraded = true;
      break;
    }
    if (!upgraded) newlyIntroduced.push(item.match);
  }

  if (newlyIntroduced.length === 0) return true;

  // Mask out all original trigger spans so words on opposite sides cannot
  // concatenate and a spoken trigger cannot ground a different replacement
  // (e.g. "papa" -> "papá") or duplicate copy.
  // Hesitations are dropped first, so a trigger spoken around one ("my uh sig")
  // still grounds.
  const segmentMatchers: LexicalMatcher[] = [];
  const leftSegByOriginalIdx = new Map<number, LexicalMatcher>();
  const rightSegByOriginalIdx = new Map<number, LexicalMatcher>();
  let cursor = 0;
  for (let i = 0; i < original.items.length; i++) {
    const seg = original.normalized
      .slice(cursor, original.items[i].start)
      .replace(HESITATION_RE, " ");
    if (seg.trim()) {
      const segMatcher = createLexicalMatcher(seg);
      segmentMatchers.push(segMatcher);
      leftSegByOriginalIdx.set(i, segMatcher);
      if (i > 0) rightSegByOriginalIdx.set(i - 1, segMatcher);
    }
    cursor = original.items[i].end;
  }
  const tail = original.normalized.slice(cursor).replace(HESITATION_RE, " ");
  if (tail.trim()) {
    const tailMatcher = createLexicalMatcher(tail);
    segmentMatchers.push(tailMatcher);
    if (original.items.length > 0) {
      rightSegByOriginalIdx.set(original.items.length - 1, tailMatcher);
    }
  }

  for (const { originalIdx, leftExtra, rightExtra } of upgradedExtraWords) {
    if (leftExtra) leftSegByOriginalIdx.get(originalIdx)?.consumeMatch(leftExtra);
    if (rightExtra) rightSegByOriginalIdx.get(originalIdx)?.consumeMatch(rightExtra);
  }

  return newlyIntroduced.every((trigger) =>
    segmentMatchers.some((segMatcher) => segMatcher.consumeMatch(trigger))
  );
}

/**
 * Reuse only what was already inserted in History. The text around the
 * triggers is unchanged by expansion, so it delimits the recorded values.
 * Never interpret those values as templates or feed them back to cleanup.
 */
export function restoreSavedSnippetExpansions(
  spoken: string,
  saved: string,
  cleaned: string,
  snippets?: Snippet[] | null,
  convertedTriggers?: ReadonlyMap<string, string>
): string | null {
  // A trigger added since dictation must not expand retroactively.
  const source = spoken.normalize("NFC");
  if (source === saved || spoken === saved) return cleaned;
  const matcher = getMatcher(snippets);
  if (!matcher) return null;
  const result = cleaned.normalize("NFC");
  const before = findSnippetTriggerRanges(source, snippets);
  // Only the reply can use a converted spelling. Keep explicit triggers
  // distinct, and reject ambiguous conversions such as 發 and 髮 to 发.
  const aliases = new Map<string, string | null>();
  const key = (value: string) =>
    resolveTriggerKey(value.trim().normalize("NFC"), matcher.replacements);
  convertedTriggers?.forEach((converted, trigger) => {
    const alias = key(converted);
    const original = key(trigger);
    const previous = matcher.replacements.has(alias) ? alias : aliases.get(alias);
    aliases.set(alias, previous === undefined || previous === original ? original : null);
  });
  const outputSnippets = aliases.size
    ? [
        ...(snippets ?? []),
        ...Array.from(aliases.keys(), (trigger) => ({ trigger, replacement: "" })),
      ]
    : snippets;
  const after = findSnippetTriggerRanges(result, outputSnippets);
  if (!before.length || before.length !== after.length) return null;

  for (const [i, range] of before.entries()) {
    const output = key(result.slice(after[i].start, after[i].end));
    const original = aliases.has(output) ? aliases.get(output) : output;
    if (key(source.slice(range.start, range.end)) !== original) return null;
  }

  const last = before.length - 1;
  const prefix = source.slice(0, before[0].start);
  const suffix = source.slice(before[last].end);
  if (!saved.startsWith(prefix) || !saved.endsWith(suffix)) return null;
  const body = saved.slice(prefix.length, saved.length - suffix.length);
  if (!body) return null;

  // Locate separators from both ends. A separator can also occur inside a
  // clipboard value. Keep ambiguous neighbors together when their intervening
  // text is unchanged, otherwise leave the row untouched.
  const gaps = before.slice(1).map((range, i) => source.slice(before[i].end, range.start));
  const rightmost: number[] = [];
  let right = body.length;
  for (let i = gaps.length - 1; i >= 0; i--) {
    if (right < gaps[i].length) return null;
    right = body.lastIndexOf(gaps[i], right - gaps[i].length);
    if (right < 0) return null;
    rightmost[i] = right;
  }

  let output = result.slice(0, after[0].start);
  let cursor = 0;
  let start = 0;
  for (const [i, gap] of gaps.entries()) {
    const at = body.indexOf(gap, cursor);
    const rewritten = result.slice(after[i].end, after[i + 1].start);
    if (at < 0 || at > rightmost[i]) return null;
    cursor = at + gap.length;
    if (at === rightmost[i]) {
      output += body.slice(start, at) + rewritten;
      start = cursor;
    } else if (gap !== rewritten) {
      return null;
    }
  }
  return output + body.slice(start) + result.slice(after[last].end);
}

interface DictionaryHintSettings {
  customDictionary?: string[] | null;
  snippets?: Snippet[] | null;
  sharedDictionaryHints?: SharedHintWords | null;
}

function wordList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((w): w is string => typeof w === "string") : [];
}

// Shared words never repeat a word seen in a higher tier (or earlier in their
// own); case-insensitive so the user's own spelling wins over a teammate's.
function dedupeBelow(words: string[], seen: Set<string>): string[] {
  const kept: string[] = [];
  for (const word of words) {
    const key = dictionaryWordKey(word);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(word);
  }
  return kept;
}

// The personal dictionary words that apply: all of them, except moved words
// whose shared copies the member hid (see SharedHintWords.suppressedPersonal).
// Without suppressed words this is the saved list itself.
export function getPersonalDictionaryWords(
  settings: DictionaryHintSettings | null | undefined
): string[] {
  const dictionary = Array.isArray(settings?.customDictionary) ? settings.customDictionary : [];
  const suppressed = wordList(settings?.sharedDictionaryHints?.suppressedPersonal);
  if (suppressed.length === 0) return dictionary;
  const suppressedKeys = new Set(suppressed.map(dictionaryWordKey));
  return dictionary.filter((word) => !suppressedKeys.has(dictionaryWordKey(word)));
}

function sharedTiers(
  settings: DictionaryHintSettings | null | undefined,
  personal: string[]
): [string[], string[]] {
  const seen = new Set(wordList(personal).map(dictionaryWordKey));
  const space = dedupeBelow(wordList(settings?.sharedDictionaryHints?.space), seen);
  const workspace = dedupeBelow(wordList(settings?.sharedDictionaryHints?.workspace), seen);
  return [space, workspace];
}

/**
 * Hint words in priority order: [personal + snippet triggers, space, workspace].
 * Snippet triggers rank with personal words for STT hints and spelling
 * preservation. The personal tier is returned as saved (no dedupe) so a list
 * without shared words is exactly what it always was.
 */
export function getDictionaryHintTiers(settings?: DictionaryHintSettings | null): string[][] {
  const dictionary = getPersonalDictionaryWords(settings);
  const snippets = Array.isArray(settings?.snippets) ? settings.snippets : [];
  const triggers = snippets
    .map((s) => s?.trigger)
    .filter((t): t is string => typeof t === "string" && t.length > 0);
  const personal = [...dictionary, ...triggers];
  return [personal, ...sharedTiers(settings, personal)];
}

/**
 * Dictionary words plus snippet triggers — the hint list fed to STT prompts
 * and spelling preservation (LLM system prompts omit unspoken snippet triggers).
 */
export function getDictionaryHintWords(settings?: DictionaryHintSettings | null): string[] {
  return getDictionaryHintTiers(settings).flat();
}

function effectiveTiers(settings?: DictionaryHintSettings | null): string[][] {
  const personal = getPersonalDictionaryWords(settings);
  return [personal, ...sharedTiers(settings, personal)];
}

/**
 * The words the user's dictionary effectively contains, for counts and display:
 * personal, then space, then workspace, without snippet triggers.
 */
export function getEffectiveDictionaryWords(settings?: DictionaryHintSettings | null): string[] {
  return effectiveTiers(settings).flat();
}

// At most this many shared words ride in any STT request (keyterms, keywords,
// prompts), so a team list must not be able to break every member's stream.
export const MAX_SHARED_KEYTERMS = 100;
// Shared keyterms only fill what the providers' limits leave beside the personal
// list, which is sent as it always was: AssemblyAI takes at most 100 keyterms of
// at most 50 characters each, and Deepgram refuses keyterms past 500 tokens,
// which ~1,000 characters of rare names and jargon stays inside.
const MAX_TOTAL_KEYTERMS = 100;
const MAX_KEYTERM_LENGTH = 50;
const MAX_TOTAL_KEYTERM_CHARS = 1000;
// Teammates' words ride in LLM system prompts; a bounded list keeps a long one
// from crowding out the instructions or a local model's context.
export const MAX_SHARED_WORDS_IN_LLM_PROMPTS = 200;
export const MAX_SHARED_CHARS_IN_LLM_PROMPTS = 2000;

interface SharedFillLimits {
  words: number;
  chars?: number;
  totalWords?: number;
  totalChars?: number;
  maxWordLength?: number;
}

const charCount = (words: string[]) => words.reduce((total, word) => total + word.length, 0);

// Every personal word, then shared words (space words first) while they fit the
// limits. The first shared word that doesn't fit ends the fill, so priority
// holds; one too long for any provider is dropped instead.
function withSharedCapped(
  [personal, space, workspace]: string[][],
  {
    words,
    chars = Infinity,
    totalWords = Infinity,
    totalChars = Infinity,
    maxWordLength = Infinity,
  }: SharedFillLimits
): string[] {
  const kept = [...personal];
  let sharedWords = 0;
  let sharedChars = 0;
  let keptChars = charCount(personal);
  for (const word of [...space, ...workspace]) {
    if (word.length > maxWordLength) continue;
    if (
      sharedWords >= words ||
      kept.length >= totalWords ||
      sharedChars + word.length > chars ||
      keptChars + word.length > totalChars
    ) {
      break;
    }
    kept.push(word);
    sharedWords++;
    sharedChars += word.length;
    keptChars += word.length;
  }
  return kept;
}

/**
 * Keyterms for STT providers: every personal word, then shared words while the
 * list stays inside the keyterm providers' limits.
 */
export function getKeytermDictionaryWords(settings?: DictionaryHintSettings | null): string[] {
  return withSharedCapped(effectiveTiers(settings), {
    words: MAX_SHARED_KEYTERMS,
    totalWords: MAX_TOTAL_KEYTERMS,
    totalChars: MAX_TOTAL_KEYTERM_CHARS,
    maxWordLength: MAX_KEYTERM_LENGTH,
  });
}

export function limitBatchKeyterms(words: string[]): string[] {
  return words
    .map((word) => word.trim().slice(0, MAX_KEYTERM_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_TOTAL_KEYTERMS);
}

/**
 * gpt-transcribe's keywords[]: every personal word and snippet trigger, at most
 * MAX_SHARED_KEYTERMS shared ones.
 */
export function getKeywordDictionaryWords(settings?: DictionaryHintSettings | null): string[] {
  return withSharedCapped(getDictionaryHintTiers(settings), { words: MAX_SHARED_KEYTERMS });
}

/**
 * Dictionary words for LLM prompts (cleanup, agent, translation, chat, notes):
 * every personal word (and snippet trigger when asked for), at most
 * MAX_SHARED_WORDS_IN_LLM_PROMPTS shared ones in MAX_SHARED_CHARS_IN_LLM_PROMPTS.
 */
export function getLlmDictionaryWords(
  settings: DictionaryHintSettings | null | undefined,
  { includeTriggers }: { includeTriggers: boolean }
): string[] {
  const tiers = includeTriggers ? getDictionaryHintTiers(settings) : effectiveTiers(settings);
  return withSharedCapped(tiers, {
    words: MAX_SHARED_WORDS_IN_LLM_PROMPTS,
    chars: MAX_SHARED_CHARS_IN_LLM_PROMPTS,
  });
}

/**
 * Splits a dictionary word list into the user's own personal words and the
 * teammates' words it carries, so a prompt can quote the shared ones as data.
 * Only shared words within the LLM prompt cap classify as shared, so an
 * on-demand spoken trigger matching a cap-excluded shared word stays personal
 * and never breaches the shared-word cap.
 */
export function splitSharedDictionaryWords(
  words: readonly string[],
  settings?: DictionaryHintSettings | null
): { personal: string[]; shared: string[] } {
  const tiers = effectiveTiers(settings);
  const personalTier = tiers[0];
  const capped = withSharedCapped(tiers, {
    words: MAX_SHARED_WORDS_IN_LLM_PROMPTS,
    chars: MAX_SHARED_CHARS_IN_LLM_PROMPTS,
  });
  const personalKeys = new Set(personalTier.map(dictionaryWordKey));
  const sharedKeys = new Set(capped.slice(personalTier.length).map(dictionaryWordKey));
  const personal: string[] = [];
  const shared: string[] = [];
  for (const word of words) {
    const key = dictionaryWordKey(word);
    if (sharedKeys.has(key) && !personalKeys.has(key)) shared.push(word);
    else personal.push(word);
  }
  return { personal, shared };
}

export interface CloudDictionaryFields {
  customDictionary: string[];
  sharedDictionary?: string[];
}

/**
 * The dictionary fields of an OpenWhispr Cloud LLM request: the user's own
 * words in `customDictionary`, and teammates' words in `sharedDictionary`,
 * which the API quotes as data. The field is left out when there are none, so a
 * personal-only body is what it always was.
 */
export function toCloudDictionaryFields(
  words: readonly string[],
  settings?: DictionaryHintSettings | null
): CloudDictionaryFields {
  const { personal, shared } = splitSharedDictionaryWords(words, settings);
  return shared.length > 0
    ? { customDictionary: personal, sharedDictionary: shared }
    : { customDictionary: personal };
}

/** toCloudDictionaryFields for the LLM dictionary words (personal + shared, no snippet triggers). */
export function getCloudLlmDictionaryFields(
  settings: DictionaryHintSettings | null | undefined
): CloudDictionaryFields {
  return toCloudDictionaryFields(
    getLlmDictionaryWords(settings, { includeTriggers: false }),
    settings
  );
}

/**
 * Ordered [personal, shared] dictionary lists sent in LLM cleanup prompts,
 * for checking whether cleanup output leaked a consecutive run from either list.
 */
export function getCleanupValidationDictionaryLists(
  words: readonly string[],
  settings?: DictionaryHintSettings | null
): string[][] {
  if (words.length === 0) return [];
  const { personal, shared } = splitSharedDictionaryWords(words, settings);
  const lists: string[][] = [];
  if (personal.length >= 2) lists.push(personal);
  if (shared.length >= 2) lists.push(shared);
  return lists;
}
