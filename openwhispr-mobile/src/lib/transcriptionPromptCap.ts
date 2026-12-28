// Per-provider budgets for the custom-dictionary transcription prompt.
// Groq rejects prompts > 896 UTF-8 bytes (also via a custom endpoint; its error
// calls them characters); 890 leaves margin, as on desktop.
export const GROQ_PROMPT_BYTES = 890;
// Whisper-family decoders read at most 223 prompt tokens and keep the tail of
// anything longer; 900 chars bounds the request without deciding which words survive.
export const WHISPER_PROMPT_CHARS = 900;
// What that 223-token window is worth in characters for a comma-separated list
// of names and terms (~2.3-2.9 chars/token). Same value as desktop's
// WHISPER_DECODER_PROMPT_CHARS.
export const WHISPER_DECODER_PROMPT_CHARS = 550;
// gpt-4o-transcribe models are LLMs with a 16k context; this guards against an
// absurd list crowding out a long dictation, not a limit anyone should hit.
export const TRANSCRIBE_PROMPT_CHARS = 8000;

interface PromptRoute {
  providerId: string;
  endpoint: string;
}

const matchesHost = (endpoint: string, host: string, includeSubdomains = false): boolean => {
  try {
    const actual = new URL(endpoint).hostname.toLowerCase();
    return actual === host || (includeSubdomains && actual.endsWith(`.${host}`));
  } catch {
    return false;
  }
};

const isGroqRoute = (route: PromptRoute): boolean =>
  route.providerId === 'groq' || matchesHost(route.endpoint, 'api.groq.com');

const isOpenRouterRoute = (route: PromptRoute): boolean =>
  route.providerId === 'openrouter' || matchesHost(route.endpoint, 'openrouter.ai', true);

// Transducer/CTC Parakeet models (TDT, TDT-CTC, CTC, RNNT) cannot take a text
// prompt or hotwords; servers such as vLLM's Parakeet plugin reject `prompt`
// with HTTP 400.
const PARAKEET_MODEL_RE = /(?:^|[-_.:\s@])parakeet(?:$|[-_.:\s@])/i;

export function isParakeetModel(modelId: string | null | undefined): boolean {
  if (typeof modelId !== 'string') return false;
  const basename =
    modelId
      .trim()
      .replace(/[/\\]+$/, '')
      .split(/[/\\]/)
      .at(-1) ?? '';
  return PARAKEET_MODEL_RE.test(basename);
}

// Matches 400/422 error bodies where a custom/self-hosted STT server explicitly
// rejects the `prompt` field. Kept in lockstep with
// ProviderRequestTransport.swift's unsupportedPromptErrorRegex so native iOS
// transport can classify while keeping raw error bodies redacted.
export const UNSUPPORTED_PROMPT_ERROR_RE =
  /\bprompts?\b(?:[^,{};.]|\.(?!\s)){0,40}\b(?:(?:not|(?:is|are)n't)\s+(?:a\s+)?(?:supported|accepted|allowed|permitted)|unsupported|unrecognized|forbidden)\b|\b(?:does\s+not|do\s+not|doesn't|don't)\s+(?:take|accept|support|allow)\s+(?:(?:a|an|the|any)\s+)?(?:(?:text|initial|transcription|input|custom)\s+)?(?:hotwords\s+or\s+)?['"]?prompts?\b|\bprompts?\b["'`]?\s*(?::|is|was)\s*(?:an?\s+)?(?:unknown|unexpected|invalid\s+(?:field|parameter|argument|keyword))\b(?!\s+(?:error|end)\b)|\b(?:unsupported|unknown|unexpected|unrecognized):?\s+["'`]?prompts?\b|\b(?:extra_forbidden|(?:unsupported|unknown|unexpected|unrecognized|forbidden|extra)(?:[\s_]+(?:form|multipart|body|request|transcription|keyword))?[\s_]+(?:field|parameter|param|argument|option|input|key|name)s?)\b(?:[^,{};.]|\.(?!\s)){0,45}(?:\{['"])?\bprompts?\b|\bprompt["']?\s*\]?\s*,\s*["']?msg["']?\s*:\s*["'][^"{};.]{0,40}not\s+permitted\b|\b(?:extra_forbidden|extra\s+(?:fields|inputs)\s+(?:are\s+)?not\s+permitted)["']?\s*,\s*["']?loc["']?\s*:\s*\[[^\]]{0,30}["']prompt["']|\b(?:unsupported|unknown|unexpected|unrecognized|forbidden)(?:[\s_]+(?:form|request|keyword))?[\s_]+(?:field|parameter|param|argument|input|key)s?["']?\s*,\s*["']?(?:param|field)["']?\s*:\s*["'](?:body\.)?prompt["']/i;

export function isUnsupportedPromptError(status: number, body: string): boolean {
  return (status === 400 || status === 422) && UNSUPPORTED_PROMPT_ERROR_RE.test(body);
}

// OpenRouter drops `prompt` on multipart /audio/transcriptions, and Parakeet
// models do not accept text prompts at all.
export function dictionaryReachesTranscriptionModel(
  input: PromptRoute & { modelId: string },
): boolean {
  return !isOpenRouterRoute(input) && !isParakeetModel(input.modelId);
}

const charLength = (str: string): number => str.length;

// UTF-8 length, counted by code point so it needs no TextEncoder. A lone
// surrogate counts 3, the most any encoder sends for it (U+FFFD). Never less
// than a string's .length, so a budget counted in bytes holds on every path
// that counts .length too.
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// How the provider counts its prompt budget, for dictionaryPromptLimit's number
// and every length checked against it. Same as desktop's dictionaryPromptLength.
export function dictionaryPromptLength(route: PromptRoute): (str: string) => number {
  return isGroqRoute(route) ? utf8ByteLength : charLength;
}

// Cuts between code points, so a character the budget can't hold is left out
// whole rather than sent as half a surrogate pair.
function sliceToLength(str: string, maxLength: number, measure: (str: string) => number): string {
  let used = 0;
  let end = 0;
  for (const ch of str) {
    const size = measure(ch);
    if (used + size > maxLength) break;
    used += size;
    end += ch.length;
  }
  return str.slice(0, end);
}

export function dictionaryPromptLimit(input: PromptRoute & { modelId: string }): number {
  if (isGroqRoute(input)) return GROQ_PROMPT_BYTES;
  if (input.modelId.toLowerCase().startsWith('gpt-4o')) return TRANSCRIBE_PROMPT_CHARS;
  return WHISPER_PROMPT_CHARS;
}

// Shared words fill a Whisper-style prompt only up to what the decoder reads:
// past it they are never decoded, so a near-silent dictation could echo them
// back. Budgets past the Whisper ones (the 4o transcribe models) are read
// whole, so they keep their own limit. Mirrors desktop's sharedDictionaryPromptChars.
export function sharedDictionaryPromptChars(limit: number): number {
  return limit <= WHISPER_PROMPT_CHARS ? Math.min(limit, WHISPER_DECODER_PROMPT_CHARS) : limit;
}

// At most this many shared words ride in a transcription prompt, as in
// desktop's keyterms, keywords and prompts (MAX_SHARED_KEYTERMS).
export const MAX_SHARED_KEYTERMS = 100;
// OpenWhispr Cloud's Gemini route keeps the first 100 terms of the prompt
// (openwhispr-api lib/providers/gemini.ts), and the prompt opens with shared
// words, so shared words must stop before the total reaches it. Same as
// desktop's PROMPT_HEAD_TERMS.
export const PROMPT_HEAD_TERMS = 100;

// The terms a provider splits a prompt entry into: a personal entry may hold commas.
const termCount = (word: string): number =>
  word.split(/[,\r\n]+/).filter((term) => term.trim()).length || 1;

export interface SharedPromptLimits {
  sharedChars?: number;
  sharedWords?: number;
  totalTerms?: number;
  // How `maxLength` and `sharedChars` are counted: .length unless the provider
  // counts otherwise (dictionaryPromptLength).
  measure?: (str: string) => number;
}

// Builds the dictionary prompt from priority tiers (personal, space, workspace).
// Whole words are kept greedily, highest tier first, so a long shared list can
// only ever crowd out lower-priority words. They are emitted lowest tier first:
// Whisper-family decoders keep the TAIL of an over-long prompt, so the user's
// own words belong there. `maxLength` bounds the whole prompt; the shared limits
// (`sharedChars` for the prompt's length once shared words join it,
// `sharedWords`, `totalTerms`) bound only the shared fill, so personal words
// keep the full limit. Both lengths are counted by `measure`. A personal-only
// list that fits is the plain ", "-joined string it always was. Ported from
// desktop dictionaryPromptCap.js.
export function formatDictionaryPrompt(
  tiers: string[][],
  maxLength: number,
  {
    sharedChars = Infinity,
    sharedWords = Infinity,
    totalTerms = Infinity,
    measure = charLength,
  }: SharedPromptLimits = {},
): string {
  const kept: string[][] = tiers.map(() => []);
  let length = 0;
  let count = 0;
  let terms = 0;
  let shared = 0;
  let full = false;
  for (let tier = 0; tier < tiers.length && !full; tier++) {
    for (const word of tiers[tier]) {
      const next = length + measure(word) + (count > 0 ? 2 : 0);
      const nextTerms = terms + termCount(word);
      // Strict priority: the first word that doesn't fit ends the fill.
      full =
        next > maxLength ||
        (tier > 0 && (next > sharedChars || shared >= sharedWords || nextTerms > totalTerms));
      if (full) break;
      length = next;
      terms = nextTerms;
      count++;
      if (tier > 0) shared++;
      kept[tier].push(word);
    }
  }
  const first = tiers[0]?.[0];
  if (count === 0 && first !== undefined && measure(first) > maxLength) {
    // A first personal entry longer than the whole budget is sent cut off (at
    // its last comma, between code points), as the trim this replaced did,
    // rather than dropping the prompt; nothing joins it. Shared words are never
    // cut. Same rule as desktop's selectDictionaryPromptTiers.
    const head = sliceToLength(first, maxLength, measure);
    const lastComma = head.lastIndexOf(',');
    const cut = lastComma > 0 ? head.slice(0, lastComma) : head;
    if (cut) kept[0].push(cut);
  }
  return kept.reverse().flat().join(', ');
}

// For prompts the app never trimmed before shared words existed: shared words
// fill up to `maxChars`, but the personal tier (tiers[0]) is always sent whole.
export function promptLimitKeepingPersonal(tiers: string[][], maxChars: number): number {
  return Math.max(maxChars, (tiers[0] ?? []).join(', ').length);
}

// The speech-to-text hint OpenWhispr Cloud gets for these tiers (TranscriptionService, and the
// snapshot the keyboard sends itself). Its Groq provider keeps only the head 896 characters, its
// Whisper decoder reads only the decoder window, and its Gemini route keeps the first
// PROMPT_HEAD_TERMS terms, so shared words fill at most that; personal words are never cut.
// Counted in characters, as the server trims it.
export function cloudDictationPrompt(tiers: string[][]): string {
  return formatDictionaryPrompt(tiers, promptLimitKeepingPersonal(tiers, GROQ_PROMPT_BYTES), {
    sharedChars: sharedDictionaryPromptChars(GROQ_PROMPT_BYTES),
    sharedWords: MAX_SHARED_KEYTERMS,
    totalTerms: PROMPT_HEAD_TERMS,
  });
}

// The initial prompt on-device Whisper gets for these tiers (dictation and meetings; Parakeet
// has no prompt input). Shared words fill at most the decoder window, within the same caps as
// OpenWhispr Cloud (as on desktop); personal words are never cut.
export function localWhisperPrompt(tiers: string[][]): string {
  return formatDictionaryPrompt(tiers, promptLimitKeepingPersonal(tiers, WHISPER_PROMPT_CHARS), {
    sharedChars: sharedDictionaryPromptChars(WHISPER_PROMPT_CHARS),
    sharedWords: MAX_SHARED_KEYTERMS,
    totalTerms: PROMPT_HEAD_TERMS,
  });
}

// The speech-to-text hint a BYOK provider route gets for these tiers (TranscriptionService, and the
// keyboard's OpenAI direct snapshot), bounded by that provider/model's prompt limit.
export function providerDictationPrompt(
  tiers: string[][],
  route: PromptRoute & { modelId: string },
): string {
  const limit = dictionaryPromptLimit(route);
  return formatDictionaryPrompt(tiers, limit, {
    sharedChars: sharedDictionaryPromptChars(limit),
    sharedWords: MAX_SHARED_KEYTERMS,
    measure: dictionaryPromptLength(route),
  });
}
