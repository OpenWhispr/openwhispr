/**
 * Multi-signal post-STT hallucination guard for mobile cloud meetings and
 * cloud backfill / whole-file recovery. Mirrors Desktop's meetingFragmentFilter.
 */

const MAX_FRAGMENT_CHARS = 4;

const LATIN_LANGUAGES = new Set(
  'af az bs ca cs cy da de en es et eu fi fr gl hr hu id is it lt lv mi ms mt nl no pl pt ro sk sl sv sw tl tr vi'.split(
    ' ',
  ),
);
const OTHER_SCRIPTS: Record<string, string[]> = {
  ar: ['Arabic'],
  fa: ['Arabic'],
  ur: ['Arabic'],
  be: ['Cyrillic'],
  bg: ['Cyrillic'],
  kk: ['Cyrillic'],
  mk: ['Cyrillic'],
  ru: ['Cyrillic'],
  sr: ['Cyrillic'],
  uk: ['Cyrillic'],
  el: ['Greek'],
  he: ['Hebrew'],
  hi: ['Devanagari'],
  mr: ['Devanagari'],
  ne: ['Devanagari'],
  hy: ['Armenian'],
  kn: ['Kannada'],
  ta: ['Tamil'],
  th: ['Thai'],
  ja: ['Han', 'Hiragana', 'Katakana'],
  ko: ['Hangul', 'Han'],
  zh: ['Han'],
};

const LETTER = /\p{L}/gu;
const UNSPACED_SCRIPT_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const DETECTABLE_SCRIPTS = [
  'Latin',
  'Cyrillic',
  'Arabic',
  'Greek',
  'Hebrew',
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala',
  'Tibetan',
  'Thai',
  'Lao',
  'Myanmar',
  'Khmer',
  'Georgian',
  'Armenian',
  'Ethiopic',
  'Han',
  'Hiragana',
  'Katakana',
  'Hangul',
];
const SCRIPT_DETECTORS = DETECTABLE_SCRIPTS.map((script) => ({
  script,
  pattern: new RegExp(`\\p{Script_Extensions=${script}}`, 'u'),
}));

const ACTIVITY_BUCKET_MS = 100;
const ACTIVITY_RETENTION_MS = 120_000;
const ACTIVITY_MIN_OBSERVED_MS = 400;
const ACTIVITY_WINDOW_PAD_MS = 500;
const ACTIVITY_MIN_ACTIVE_MS = 100;
const AUDIBLE_BUCKET_RMS_FLOOR = 0.0025;
const AUDIBLE_BUCKET_PEAK_FLOOR = 0.012;
const LOW_ENERGY_RMS_CEILING = 0.0055;

const SEVERE_LOW_LOGPROB = -1.85;
const SHORT_OR_QUIET_LOW_LOGPROB = -1.35;
const TAIL_ARTIFACT_LOW_LOGPROB = -1.0;

const SCRIPT_INFERENCE_MIN_TURNS = 5;
const SCRIPT_INFERENCE_MIN_WORDS = 30;
const SCRIPT_INFERENCE_MIN_SHARE = 0.05;

const NON_SPEECH_SINGLE_CHAR = /^[\s.,!?…\-–—~*·•♪♫]$/u;
const BRACKET_PAIRS = new Map<string, string>([
  ['[', ']'],
  ['(', ')'],
  ['<', '>'],
]);

function isNonSpeechAnnotation(text: string): boolean {
  if (!text) return false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const closing = BRACKET_PAIRS.get(ch);
    if (closing) {
      const closeIdx = text.indexOf(closing, i + 1);
      const spanLen = closeIdx - i - 1;
      if (closeIdx === -1 || spanLen < 1 || spanLen > 48) return false;
      i = closeIdx + 1;
      continue;
    }
    if (ch === '♪') {
      const closeIdx = text.indexOf('♪', i + 1);
      if (closeIdx !== -1 && closeIdx - i - 1 <= 64) {
        i = closeIdx + 1;
        continue;
      }
    }
    if (!NON_SPEECH_SINGLE_CHAR.test(ch)) return false;
    i += 1;
  }
  return true;
}

function normalizePhrase(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const KNOWN_BOILERPLATE = new Set(
  [
    'thank you for watching',
    'thanks for watching',
    'thank you for watching everyone',
    'thanks for watching everyone',
    'thanks for watching this video',
    'thank you for watching this video',
    'thank you so much for watching',
    'thanks so much for watching',
    'please subscribe',
    'like and subscribe',
    'please like and subscribe',
    'subscribe to my channel',
    'subscribe to the channel',
    'subscribe for more',
    'see you in the next video',
    'subtitles by the amara org community',
    'subtitles by amara org',
    'captions by amara org',
    'amara org',
    'mbc news',
    'sbs news',
    'kbs news',
    'blank audio',
    'ご視聴ありがとうございました',
    'ご視聴いただきありがとうございます',
    'チャンネル登録よろしくお願いします',
    '字幕提供',
    '谢谢观看',
    '感谢收看',
    '请订阅',
    '请点赞订阅',
    '시청해주셔서 감사합니다',
    '구독과 좋아요',
    'подписывайтесь на канал',
    'спасибо за просмотр',
    'merci d avoir regarde',
    'vielen dank furs zuschauen',
    'gracias por ver',
    'obrigado por assistir',
  ].map(normalizePhrase),
);

const KNOWN_BOILERPLATE_PREFIXES = [
  'subtitles by ',
  'captions by ',
  'transcribed by ',
  'translated by ',
];

const LOW_EVIDENCE_TAIL_ARTIFACTS = new Set([
  'you',
  'bye',
  'bye bye',
  'thank you',
  'thanks',
  'um',
  'uh',
  'hmm',
  'oh',
  'mm',
]);

const UNIVERSAL_LATIN_TOKENS = new Set([
  'ok',
  'okay',
  'ai',
  'api',
  'ui',
  'ux',
  'pr',
  'ci',
  'cd',
  'id',
  'tv',
  'hr',
  'qa',
  'pm',
  'vp',
  'it',
  'ip',
  'os',
  'db',
  'ml',
  'llm',
  'sdk',
  'sql',
  'url',
  'pdf',
  'csv',
  'ios',
  'mac',
]);

export interface AudioActivityTelemetry {
  observedMs: number;
  activeMs: number;
  maxRms: number;
}

export interface HallucinationDecision {
  action: 'keep' | 'trim' | 'drop';
  text: string;
  reason: string | null;
}

export interface EvaluateTranscriptOptions {
  languages?: readonly string[];
  avgLogprob?: number | null;
  audioTelemetry?: AudioActivityTelemetry | null;
  dictionaryTerms?: readonly string[];
  dictionarySet?: ReadonlySet<string>;
  inferredScriptPattern?: RegExp | null;
}

function countWords(text: string): number {
  const normalized = normalizePhrase(text);
  if (!normalized) return 0;
  let count = 0;
  for (const token of normalized.split(' ')) {
    if (!token) continue;
    const unspacedRuns = token.match(UNSPACED_SCRIPT_RUN);
    if (!unspacedRuns) {
      count += 1;
      continue;
    }
    for (const run of unspacedRuns) {
      const baseLen = [...run.replace(/\p{M}/gu, '')].length;
      count += Math.max(1, Math.ceil(baseLen / 2));
    }
    const remainder = token.replace(UNSPACED_SCRIPT_RUN, ' ').trim();
    if (remainder) {
      count += remainder.split(/\s+/).length;
    }
  }
  return count;
}

function expectedScriptPattern(languages: readonly string[]): RegExp | null {
  const scripts = ['Latin', 'Common'];
  for (const language of languages) {
    const base = String(language).toLowerCase().split('-')[0];
    if (OTHER_SCRIPTS[base]) scripts.push(...OTHER_SCRIPTS[base]);
    else if (!LATIN_LANGUAGES.has(base)) return null;
  }
  return new RegExp(`[${scripts.map((s) => `\\p{Script_Extensions=${s}}`).join('')}]`, 'u');
}

function isPureNonLatinLanguages(languages: readonly string[]): boolean {
  if (languages.length === 0) return false;
  return languages.every((language) => {
    const base = String(language).toLowerCase().split('-')[0];
    return Boolean(OTHER_SCRIPTS[base]);
  });
}

export function isWrongScriptFragment(text: string, languages: readonly string[]): boolean {
  const trimmed = text.trim();
  if (!languages.length || [...trimmed].length > MAX_FRAGMENT_CHARS) return false;
  const expected = expectedScriptPattern(languages);
  if (!expected) return false;
  return (trimmed.match(LETTER) ?? []).some((letter) => !expected.test(letter));
}

export function inspectRepetitionLoop(rawText: string): {
  action: 'keep' | 'trim' | 'drop';
  text: string;
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { action: 'keep', text: trimmed };

  const tokens = trimmed.split(/\s+/);
  const norm = tokens.map((token) =>
    token.toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ''),
  );

  for (let n = 1; n <= 4; n++) {
    const minRepeats = n === 1 ? 5 : 4;
    if (tokens.length < n * minRepeats) continue;

    for (let start = 0; start <= tokens.length - n * minRepeats; start++) {
      let empty = false;
      for (let k = 0; k < n; k++) {
        if (!norm[start + k]) {
          empty = true;
          break;
        }
      }
      if (empty) continue;
      // A phrase made of one word is that word repeated, which the one-word pass judged.
      if (n > 1 && norm.slice(start, start + n).every((token) => token === norm[start])) continue;

      let repeats = 1;
      while (start + (repeats + 1) * n <= tokens.length) {
        let matches = true;
        for (let k = 0; k < n; k++) {
          if (norm[start + repeats * n + k] !== norm[start + k]) {
            matches = false;
            break;
          }
        }
        if (!matches) break;
        repeats += 1;
      }

      if (repeats >= minRepeats) {
        const loopWords = repeats * n;
        const loopEnd = start + loopWords;
        // Only a segment that is nothing but the repeat is dropped; words around it are speech.
        if (loopWords === tokens.length) {
          return { action: 'drop', text: '' };
        }
        const mostlyLoop = loopWords / tokens.length >= 0.6;
        // One word said over and over inside a longer utterance is emphasis ("no no no no no").
        if (n === 1 && !mostlyLoop) continue;
        if (start >= 4 && loopEnd >= tokens.length - n) {
          const prefix = tokens
            .slice(0, start)
            .join(' ')
            .replace(/[,;:\-–—\s]+$/, '')
            .trim();
          if (prefix) return { action: 'trim', text: prefix };
        }
        const trailingWords = tokens.length - loopEnd;
        if (start === 0 && trailingWords >= 4 && !mostlyLoop) {
          const suffix = tokens
            .slice(loopEnd)
            .join(' ')
            .replace(/^[,;:\-–—\s]+/, '')
            .trim();
          if (suffix) return { action: 'trim', text: suffix };
        }
        if (mostlyLoop) {
          // The repeat is said once, and the words around it stay.
          return {
            action: 'trim',
            text: [...tokens.slice(0, start + n), ...tokens.slice(loopEnd)].join(' '),
          };
        }
      }
    }
  }

  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 10 && !trimmed.includes(' ')) {
    const match = compact.match(/^([\p{L}\p{M}]{2,6})\1{4,}/u);
    if (match && match[0].length / compact.length >= 0.6) {
      return { action: 'drop', text: '' };
    }
  }

  return { action: 'keep', text: trimmed };
}

function normalizeDictionarySet(terms?: readonly string[]): Set<string> {
  const set = new Set<string>();
  if (!terms) return set;
  for (const term of terms) {
    const normalized = normalizePhrase(term);
    if (!normalized) continue;
    set.add(normalized);
    for (const part of normalized.split(' ')) {
      if (part.length >= 2) set.add(part);
    }
  }
  return set;
}

export function evaluateMeetingTranscript(
  rawText: string,
  options: EvaluateTranscriptOptions = {},
): HallucinationDecision {
  const trimmed = rawText.trim();
  if (!trimmed) return { action: 'drop', text: '', reason: 'empty' };

  const languages = options.languages ?? [];
  const avgLogprob =
    typeof options.avgLogprob === 'number' && Number.isFinite(options.avgLogprob)
      ? options.avgLogprob
      : null;
  const telemetry = options.audioTelemetry ?? null;
  const hasTelemetry = Boolean(telemetry && telemetry.observedMs >= ACTIVITY_MIN_OBSERVED_MS);
  const lowEnergy = hasTelemetry && (telemetry?.maxRms ?? 0) < LOW_ENERGY_RMS_CEILING;

  if (isNonSpeechAnnotation(trimmed)) {
    return { action: 'drop', text: '', reason: 'non_speech_annotation' };
  }

  if (isWrongScriptFragment(trimmed, languages)) {
    return { action: 'drop', text: '', reason: 'wrong_script' };
  }

  if (
    !languages.length &&
    options.inferredScriptPattern &&
    [...trimmed].length <= MAX_FRAGMENT_CHARS
  ) {
    const letters = trimmed.match(LETTER) ?? [];
    if (
      letters.length > 0 &&
      letters.some((letter) => !options.inferredScriptPattern?.test(letter))
    ) {
      return { action: 'drop', text: '', reason: 'inferred_wrong_script' };
    }
  }

  if (hasTelemetry && (telemetry?.activeMs ?? 0) < ACTIVITY_MIN_ACTIVE_MS) {
    return { action: 'drop', text: '', reason: 'no_local_speech' };
  }

  const normalized = normalizePhrase(trimmed);
  const words = countWords(trimmed);
  const lowEvidence = lowEnergy || (avgLogprob !== null && avgLogprob < TAIL_ARTIFACT_LOW_LOGPROB);

  if (
    normalized &&
    (KNOWN_BOILERPLATE.has(normalized) ||
      ((words <= 8 || lowEvidence) &&
        KNOWN_BOILERPLATE_PREFIXES.some((prefix) => normalized.startsWith(prefix))))
  ) {
    return { action: 'drop', text: '', reason: 'known_boilerplate' };
  }

  if (normalized && LOW_EVIDENCE_TAIL_ARTIFACTS.has(normalized) && lowEvidence) {
    return { action: 'drop', text: '', reason: 'low_evidence_tail' };
  }

  if (
    isPureNonLatinLanguages(languages) &&
    words > 0 &&
    words <= 2 &&
    /[a-z]/i.test(trimmed) &&
    /^[a-z0-9\s.,!?'"-]+$/i.test(trimmed) &&
    lowEvidence
  ) {
    const dictSet = options.dictionarySet ?? normalizeDictionarySet(options.dictionaryTerms);
    const tokens = normalized.split(' ').filter(Boolean);
    const allKnown =
      dictSet.has(normalized) ||
      (tokens.length > 0 &&
        tokens.every((token) => UNIVERSAL_LATIN_TOKENS.has(token) || dictSet.has(token)));
    if (!allKnown) {
      return { action: 'drop', text: '', reason: 'non_latin_low_evidence_latin' };
    }
  }

  if (avgLogprob !== null) {
    if (avgLogprob < SEVERE_LOW_LOGPROB) {
      return { action: 'drop', text: '', reason: 'very_low_logprob' };
    }
    if (avgLogprob < SHORT_OR_QUIET_LOW_LOGPROB && (words <= 4 || lowEnergy)) {
      return { action: 'drop', text: '', reason: 'low_logprob_fragment' };
    }
  }

  const repetition = inspectRepetitionLoop(trimmed);
  // A repeat heard at speaking level was said; with no audio to go by it is taken as a loop.
  if (repetition.action === 'drop' && !(hasTelemetry && !lowEnergy)) {
    return { action: 'drop', text: '', reason: 'repetition_loop' };
  }
  if (repetition.action === 'trim') {
    return { action: 'trim', text: repetition.text, reason: 'repetition_loop_trimmed' };
  }

  return { action: 'keep', text: trimmed, reason: null };
}

export interface MeetingHallucinationGuard {
  recordAudioActivity(startMs: number, endMs: number, rms: number, peak?: number): void;
  getAudioTelemetry(startMs: number | null, endMs: number | null): AudioActivityTelemetry | null;
  evaluateFinal(
    rawText: string,
    meta?: {
      startMs?: number | null;
      endMs?: number | null;
      avgLogprob?: number | null;
    },
  ): HallucinationDecision;
}

export function createMeetingHallucinationGuard(
  options: {
    language?: string;
    spokenLanguages?: readonly string[];
    dictionaryTerms?: readonly string[];
  } = {},
): MeetingHallucinationGuard {
  const languages =
    options.language && options.language !== 'auto'
      ? [options.language]
      : [...(options.spokenLanguages ?? [])];
  const dictionarySet = normalizeDictionarySet(options.dictionaryTerms);

  const buckets = new Map<number, { rms: number; active: boolean }>();
  const scriptCounts = new Map<string, number>();
  let unmatchedLetters = 0;
  let confirmedTurns = 0;
  let confirmedWords = 0;
  let inferredScriptPattern: RegExp | null = null;

  const recordAudioActivity = (startMs: number, endMs: number, rms: number, peak = rms): void => {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
    const safeRms = Number.isFinite(rms) ? Math.max(0, rms) : 0;
    const safePeak = Number.isFinite(peak) ? Math.max(0, peak) : safeRms;
    const active = safeRms >= AUDIBLE_BUCKET_RMS_FLOOR || safePeak >= AUDIBLE_BUCKET_PEAK_FLOOR;
    const firstBucket = Math.floor(startMs / ACTIVITY_BUCKET_MS);
    const lastBucket = Math.floor((endMs - 1) / ACTIVITY_BUCKET_MS);
    for (let b = firstBucket; b <= lastBucket; b++) {
      const existing = buckets.get(b);
      if (existing) {
        if (safeRms > existing.rms) existing.rms = safeRms;
        if (active) existing.active = true;
      } else {
        buckets.set(b, { rms: safeRms, active });
      }
    }
    const maxBuckets = Math.ceil(ACTIVITY_RETENTION_MS / ACTIVITY_BUCKET_MS);
    if (buckets.size > maxBuckets + 200) {
      const cutoff = lastBucket - maxBuckets;
      for (const key of buckets.keys()) {
        if (key < cutoff) buckets.delete(key);
        else break;
      }
    }
  };

  const getAudioTelemetry = (
    startMs: number | null,
    endMs: number | null,
  ): AudioActivityTelemetry | null => {
    if (startMs === null || !Number.isFinite(startMs) || buckets.size === 0) return null;
    const safeEnd =
      endMs !== null && Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 1000;
    const firstBucket = Math.floor((startMs - ACTIVITY_WINDOW_PAD_MS) / ACTIVITY_BUCKET_MS);
    const lastBucket = Math.floor((safeEnd + ACTIVITY_WINDOW_PAD_MS) / ACTIVITY_BUCKET_MS);
    let observedBuckets = 0;
    let activeBuckets = 0;
    let maxRms = 0;
    for (let b = firstBucket; b <= lastBucket; b++) {
      const entry = buckets.get(b);
      if (!entry) continue;
      observedBuckets += 1;
      if (entry.active) activeBuckets += 1;
      if (entry.rms > maxRms) maxRms = entry.rms;
    }
    return {
      observedMs: observedBuckets * ACTIVITY_BUCKET_MS,
      activeMs: activeBuckets * ACTIVITY_BUCKET_MS,
      maxRms,
    };
  };

  const observeConfirmedText = (text: string): void => {
    const words = countWords(text);
    if (words < 2) return;
    confirmedTurns += 1;
    confirmedWords += words;
    for (const letter of text.match(LETTER) ?? []) {
      let matched = false;
      for (const { script, pattern } of SCRIPT_DETECTORS) {
        if (pattern.test(letter)) {
          scriptCounts.set(script, (scriptCounts.get(script) ?? 0) + 1);
          matched = true;
          break;
        }
      }
      if (!matched) {
        unmatchedLetters += 1;
      }
    }
    if (
      confirmedTurns >= SCRIPT_INFERENCE_MIN_TURNS &&
      confirmedWords >= SCRIPT_INFERENCE_MIN_WORDS
    ) {
      let detectedLetters = 0;
      for (const count of scriptCounts.values()) detectedLetters += count;
      const totalLetters = detectedLetters + unmatchedLetters;
      if (totalLetters > 0) {
        if (unmatchedLetters / totalLetters >= SCRIPT_INFERENCE_MIN_SHARE) {
          inferredScriptPattern = null;
          return;
        }
        const activeScripts = new Set(['Latin', 'Common']);
        let hasActiveScript = false;
        for (const [script, count] of scriptCounts.entries()) {
          if (count / totalLetters >= SCRIPT_INFERENCE_MIN_SHARE) {
            activeScripts.add(script);
            hasActiveScript = true;
          }
        }
        if (activeScripts.has('Hiragana') || activeScripts.has('Katakana')) {
          activeScripts.add('Han');
          activeScripts.add('Hiragana');
          activeScripts.add('Katakana');
        }
        if (activeScripts.has('Hangul')) {
          activeScripts.add('Han');
        }
        if (hasActiveScript) {
          inferredScriptPattern = new RegExp(
            `[${[...activeScripts].map((s) => `\\p{Script_Extensions=${s}}`).join('')}]`,
            'u',
          );
        }
      }
    }
  };

  const evaluateFinal = (
    rawText: string,
    meta: {
      startMs?: number | null;
      endMs?: number | null;
      avgLogprob?: number | null;
    } = {},
  ): HallucinationDecision => {
    const audioTelemetry = getAudioTelemetry(meta.startMs ?? null, meta.endMs ?? null);
    const decision = evaluateMeetingTranscript(rawText, {
      languages,
      avgLogprob: meta.avgLogprob,
      audioTelemetry,
      dictionarySet,
      inferredScriptPattern: !languages.length ? inferredScriptPattern : null,
    });
    if (decision.action !== 'drop') {
      observeConfirmedText(decision.text);
    }
    return decision;
  };

  return {
    recordAudioActivity,
    getAudioTelemetry,
    evaluateFinal,
  };
}
