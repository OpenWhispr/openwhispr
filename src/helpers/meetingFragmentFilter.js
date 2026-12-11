const { resolveSarvamInputLanguage } = require("../utils/sarvam");

/**
 * Drops the tiny wrong-language rows transcription models invent from noise and
 * crosstalk (어., Да., うん。), 83% of which are four characters or fewer.
 */
const MAX_FRAGMENT_CHARS = 4;

const LATIN_LANGUAGES = new Set(
  "af az bs ca cs cy da de en es et eu fi fr gl hr hu id is it lt lv mi ms mt nl no pl pt ro sk sl sv sw tl tr vi".split(
    " "
  )
);
const OTHER_SCRIPTS = {
  ar: ["Arabic"],
  fa: ["Arabic"],
  ur: ["Arabic"],
  be: ["Cyrillic"],
  bg: ["Cyrillic"],
  kk: ["Cyrillic"],
  mk: ["Cyrillic"],
  ru: ["Cyrillic"],
  sr: ["Cyrillic"],
  uk: ["Cyrillic"],
  el: ["Greek"],
  he: ["Hebrew"],
  hi: ["Devanagari"],
  mr: ["Devanagari"],
  ne: ["Devanagari"],
  hy: ["Armenian"],
  kn: ["Kannada"],
  ta: ["Tamil"],
  th: ["Thai"],
  ja: ["Han", "Hiragana", "Katakana"],
  ko: ["Hangul", "Han"],
  zh: ["Han"],
};

const LETTER = /\p{L}/gu;

const DETECTABLE_SCRIPTS = [
  "Latin",
  "Cyrillic",
  "Arabic",
  "Greek",
  "Hebrew",
  "Devanagari",
  "Bengali",
  "Telugu",
  "Tamil",
  "Kannada",
  "Malayalam",
  "Gujarati",
  "Gurmukhi",
  "Armenian",
  "Georgian",
  "Thai",
  "Khmer",
  "Myanmar",
  "Lao",
  "Sinhala",
  "Tibetan",
  "Ethiopic",
  "Han",
  "Hiragana",
  "Katakana",
  "Hangul",
];
const SCRIPT_DETECTORS = DETECTABLE_SCRIPTS.map((script) => ({
  script,
  pattern: new RegExp(`\\p{Script_Extensions=${script}}`, "u"),
}));

const NO_SPACE_SCRIPT_CLASS =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Khmer}\\p{Script=Lao}\\p{Script=Myanmar}]";
const NO_SPACE_SCRIPT_RE = new RegExp(NO_SPACE_SCRIPT_CLASS, "u");
const NO_SPACE_SCRIPT_GLOBAL_RE = new RegExp(NO_SPACE_SCRIPT_CLASS, "gu");
const NO_SPACE_LETTER_RE = new RegExp(`(?=\\p{L})${NO_SPACE_SCRIPT_CLASS}`, "gu");

// Audio-activity bucket ring: 100 ms buckets, 2 minutes retained per source.
const ACTIVITY_BUCKET_MS = 100;
const ACTIVITY_RETENTION_MS = 120_000;
const ACTIVITY_MIN_OBSERVED_MS = 400;
const ACTIVITY_WINDOW_PAD_MS = 500;
const ACTIVITY_MIN_ACTIVE_MS = 100;
const AUDIBLE_BUCKET_RMS_FLOOR = 0.0015;
const AUDIBLE_BUCKET_PEAK_FLOOR = 0.006;
const LOW_ENERGY_RMS_CEILING = 0.0055;

// Logprob confidence gates (OpenAI Realtime token logprobs).
const SEVERE_LOW_LOGPROB = -1.85;
const SHORT_OR_QUIET_LOW_LOGPROB = -1.35;
const TAIL_ARTIFACT_LOW_LOGPROB = -1.0;

// Dynamic auto-language script inference thresholds.
const SCRIPT_INFERENCE_MIN_TURNS = 5;
const SCRIPT_INFERENCE_MIN_WORDS = 30;
const SCRIPT_INFERENCE_MIN_SHARE = 0.05;

// Pure non-speech stage directions emitted by Whisper/GPT-4o on music or silence.
const NON_SPEECH_SINGLE_CHAR = /^[\s.,!?…\-–—~*·•♪♫]$/u;
const BRACKET_PAIRS = new Map([
  ["[", "]"],
  ["(", ")"],
  ["<", ">"],
]);

function isNonSpeechAnnotation(text) {
  if (!text) return false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const closing = BRACKET_PAIRS.get(ch);
    if (closing) {
      const closeIdx = text.indexOf(closing, i + 1);
      const spanLen = closeIdx - i - 1;
      if (closeIdx === -1 || spanLen < 1 || spanLen > 48) return false;
      i = closeIdx + 1;
      continue;
    }
    if (ch === "♪") {
      const closeIdx = text.indexOf("♪", i + 1);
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

function normalizePhrase(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Known exact-phrase Whisper/GPT-4o silence hallucinations (normalized lowercase,
// punctuation stripped). Only unambiguously non-conversational boilerplate belongs here.
const KNOWN_BOILERPLATE = new Set(
  [
    "thank you for watching",
    "thanks for watching",
    "thank you for watching everyone",
    "thanks for watching everyone",
    "thanks for watching this video",
    "thank you for watching this video",
    "thank you so much for watching",
    "thanks so much for watching",
    "please subscribe",
    "like and subscribe",
    "please like and subscribe",
    "subscribe to my channel",
    "subscribe to the channel",
    "subscribe for more",
    "see you in the next video",
    "subtitles by the amara org community",
    "subtitles by amara org",
    "captions by amara org",
    "amara org",
    "mbc news",
    "sbs news",
    "kbs news",
    "blank audio",
    "ご視聴ありがとうございました",
    "ご視聴いただきありがとうございます",
    "チャンネル登録よろしくお願いします",
    "字幕提供",
    "谢谢观看",
    "感谢收看",
    "请订阅",
    "请点赞订阅",
    "시청해주셔서 감사합니다",
    "구독과 좋아요",
    "подписывайтесь на канал",
    "спасибо за просмотр",
    "merci d avoir regarde",
    "vielen dank furs zuschauen",
    "gracias por ver",
    "obrigado por assistir",
  ]
    .map(normalizePhrase)
    .filter(Boolean)
);

const KNOWN_BOILERPLATE_PREFIXES = [
  "subtitles by ",
  "captions by ",
  "transcribed by ",
  "translated by ",
];

// Short filler/closing words that are genuine in normal speech, so they are ONLY
// filtered when corroborated by near-silent local audio or low model logprob.
const LOW_EVIDENCE_TAIL_ARTIFACTS = new Set([
  "you",
  "bye",
  "bye bye",
  "thank you",
  "thanks",
  "um",
  "uh",
  "hmm",
  "oh",
  "mm",
]);

// Universal short Latin tokens valid even inside pure non-Latin meetings.
const UNIVERSAL_LATIN_TOKENS = new Set([
  "ok",
  "okay",
  "ai",
  "api",
  "ui",
  "ux",
  "pr",
  "ci",
  "cd",
  "id",
  "tv",
  "hr",
  "qa",
  "pm",
  "vp",
  "it",
  "ip",
  "os",
  "db",
  "ml",
  "llm",
  "sdk",
  "sql",
  "url",
  "pdf",
  "csv",
  "ios",
  "mac",
]);

function countWords(text) {
  const normalized = normalizePhrase(text);
  if (!normalized) return 0;
  const tokens = normalized.split(" ").filter(Boolean);
  if (!NO_SPACE_SCRIPT_RE.test(normalized)) {
    return tokens.length;
  }
  let total = 0;
  for (const token of tokens) {
    const unspacedLetters = token.match(NO_SPACE_LETTER_RE);
    if (unspacedLetters) {
      const remainder = token.replace(NO_SPACE_SCRIPT_GLOBAL_RE, "").replace(/\p{M}+/gu, "");
      total += Math.ceil(unspacedLetters.length / 2) + (remainder.length > 0 ? 1 : 0);
    } else {
      total += 1;
    }
  }
  return total;
}

// Null when any language's scripts are unknown, since then nothing can be called wrong.
function expectedScriptPattern(languages) {
  // Latin and script-neutral letters (µ) are always allowed: brand names, "OK" and "5µs" go anywhere.
  const scripts = ["Latin", "Common"];
  for (const language of languages) {
    const base = String(language).toLowerCase().split("-")[0];
    if (OTHER_SCRIPTS[base]) scripts.push(...OTHER_SCRIPTS[base]);
    else if (!LATIN_LANGUAGES.has(base)) return null;
  }
  return new RegExp(`[${scripts.map((s) => `\\p{Script_Extensions=${s}}`).join("")}]`, "u");
}

function isPureNonLatinLanguages(languages) {
  if (!Array.isArray(languages) || languages.length === 0) return false;
  return languages.every((language) => {
    const base = String(language).toLowerCase().split("-")[0];
    return Boolean(OTHER_SCRIPTS[base]);
  });
}

function isWrongScriptFragment(text, languages) {
  const trimmed = text.trim();
  if (!languages.length || [...trimmed].length > MAX_FRAGMENT_CHARS) return false;
  const expected = expectedScriptPattern(languages);
  if (!expected) return false;
  return (trimmed.match(LETTER) ?? []).some((letter) => !expected.test(letter));
}

// The meeting's language when one is set; for "auto", the languages the user speaks.
function fragmentFilterLanguages(options) {
  if (options?.provider === "sarvam-realtime") {
    // The socket auto-detects an unsupported preference, including for a short reply.
    const hint = resolveSarvamInputLanguage(options.language);
    return hint === "auto" ? [] : [hint];
  }
  const language = options?.language;
  if (language && language !== "auto") return [language];
  return Array.isArray(options?.spokenLanguages) ? options.spokenLanguages : [];
}

/**
 * Detects degenerate consecutive n-gram repetition loops ("I think I think I think I think",
 * "the the the the the") emitted by autoregressive decoders on silence or crosstalk.
 * Returns { action: "keep" | "trim" | "drop", text }.
 */
function inspectRepetitionLoop(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { action: "keep", text: trimmed };

  const tokens = trimmed.split(/\s+/);
  const norm = tokens.map((token) =>
    token.toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "")
  );

  // Check n-grams of length 1..4 for sustained consecutive runs.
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
        // Preserve a meaningful prefix (>= 4 real words) before a trailing loop.
        if (start >= 4 && loopEnd >= tokens.length - n) {
          const prefix = tokens
            .slice(0, start)
            .join(" ")
            .replace(/[,;:\-–—\s]+$/, "")
            .trim();
          if (prefix) return { action: "trim", text: prefix };
        }
        if (loopWords / tokens.length >= 0.6) {
          return { action: "drop", text: "" };
        }
        // Trim a leading repetition loop when substantial real speech follows.
        if (start === 0 && tokens.length - loopEnd >= 4) {
          const suffix = tokens
            .slice(loopEnd)
            .join(" ")
            .replace(/^[,;:\-–—\s]+/, "")
            .trim();
          if (suffix) return { action: "trim", text: suffix };
        }
      }
    }
  }

  // CJK/unspaced script repetition loop: 2–6 char unit repeated ≥5 times consecutively.
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length >= 10 && !trimmed.includes(" ")) {
    const cjkLoop = /^([\p{L}\p{M}]{2,6})\1{4,}/u;
    const match = compact.match(cjkLoop);
    if (match && match[0].length / compact.length >= 0.6) {
      return { action: "drop", text: "" };
    }
  }

  return { action: "keep", text: trimmed };
}

function normalizeDictionarySet(terms) {
  const set = new Set();
  if (!Array.isArray(terms)) return set;
  for (const term of terms) {
    const normalized = normalizePhrase(term);
    if (!normalized) continue;
    set.add(normalized);
    for (const part of normalized.split(" ")) {
      if (part.length >= 2) set.add(part);
    }
  }
  return set;
}

function sameTermList(a, b) {
  if (a === b) return true;
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i] !== listB[i]) return false;
  }
  return true;
}

function evaluateMeetingTranscript(rawText, options = {}) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { action: "drop", text: "", reason: "empty" };

  const languages = Array.isArray(options.languages) ? options.languages : [];
  const avgLogprob =
    typeof options.avgLogprob === "number" && Number.isFinite(options.avgLogprob)
      ? options.avgLogprob
      : null;
  const telemetry = options.audioTelemetry || null;
  const hasTelemetry = Boolean(telemetry && telemetry.observedMs >= ACTIVITY_MIN_OBSERVED_MS);
  const lowEnergy =
    hasTelemetry && !telemetry?.boundsUncertain && telemetry.maxRms < LOW_ENERGY_RMS_CEILING;
  const allowNoLocalSpeechDrop =
    options.allowNoLocalSpeechDrop !== false && !telemetry?.boundsUncertain;

  // 1. Pure non-speech annotations ([Music], (silence), ♪ ... ♪).
  if (isNonSpeechAnnotation(trimmed)) {
    return { action: "drop", text: "", reason: "non_speech_annotation" };
  }

  // 2. Explicit wrong-script short fragment check.
  if (isWrongScriptFragment(trimmed, languages)) {
    return { action: "drop", text: "", reason: "wrong_script" };
  }

  // 3. Inferred wrong-script check (active in language: "auto" once meeting script is established).
  if (
    !languages.length &&
    options.inferredScriptPattern &&
    [...trimmed].length <= MAX_FRAGMENT_CHARS
  ) {
    const letters = trimmed.match(LETTER) ?? [];
    if (
      letters.length > 0 &&
      letters.some((letter) => !options.inferredScriptPattern.test(letter))
    ) {
      return { action: "drop", text: "", reason: "inferred_wrong_script" };
    }
  }

  // 4. Local audio activity cross-check: reject hallucinations emitted over digital/ambient silence.
  if (hasTelemetry && allowNoLocalSpeechDrop && telemetry.activeMs < ACTIVITY_MIN_ACTIVE_MS) {
    return { action: "drop", text: "", reason: "no_local_speech" };
  }

  const words = countWords(trimmed);

  // 5. Known Whisper/GPT-4o boilerplate hallucinations.
  const normalized = normalizePhrase(trimmed);
  if (
    normalized &&
    (KNOWN_BOILERPLATE.has(normalized) ||
      (KNOWN_BOILERPLATE_PREFIXES.some((prefix) => normalized.startsWith(prefix)) &&
        (words <= 8 ||
          lowEnergy ||
          (avgLogprob !== null && avgLogprob < TAIL_ARTIFACT_LOW_LOGPROB))))
  ) {
    return { action: "drop", text: "", reason: "known_boilerplate" };
  }

  // 6. Low-evidence short tail artifacts ("You.", "Bye.", "Thank you.") when energy or logprob is poor.
  if (
    normalized &&
    LOW_EVIDENCE_TAIL_ARTIFACTS.has(normalized) &&
    (lowEnergy || (avgLogprob !== null && avgLogprob < TAIL_ARTIFACT_LOW_LOGPROB))
  ) {
    return { action: "drop", text: "", reason: "low_evidence_tail" };
  }

  // 7. Pure non-Latin meeting: catch low-evidence Latin hallucinations unless in dictionary/universal list.
  if (
    isPureNonLatinLanguages(languages) &&
    words > 0 &&
    words <= 2 &&
    /[a-z]/i.test(trimmed) &&
    /^[a-z0-9\s.,!?'"-]+$/i.test(trimmed) &&
    (lowEnergy || (avgLogprob !== null && avgLogprob < TAIL_ARTIFACT_LOW_LOGPROB))
  ) {
    const dictSet = options.dictionarySet || normalizeDictionarySet(options.dictionaryTerms);
    const tokens = normalized.split(" ").filter(Boolean);
    const allKnown =
      dictSet.has(normalized) ||
      (tokens.length > 0 &&
        tokens.every((token) => UNIVERSAL_LATIN_TOKENS.has(token) || dictSet.has(token)));
    if (!allKnown) {
      return { action: "drop", text: "", reason: "non_latin_low_evidence_latin" };
    }
  }

  // 8. Model logprob confidence gate.
  if (avgLogprob !== null) {
    if (avgLogprob < SEVERE_LOW_LOGPROB) {
      return { action: "drop", text: "", reason: "very_low_logprob" };
    }
    if (avgLogprob < SHORT_OR_QUIET_LOW_LOGPROB && (words <= 4 || lowEnergy)) {
      return { action: "drop", text: "", reason: "low_logprob_fragment" };
    }
  }

  // 9. Degenerate n-gram repetition loop detection / trailing-loop trim.
  const repetition = inspectRepetitionLoop(trimmed);
  if (repetition.action === "drop") {
    return { action: "drop", text: "", reason: "repetition_loop" };
  }
  if (repetition.action === "trim") {
    return { action: "trim", text: repetition.text, reason: "repetition_loop_trimmed" };
  }

  return { action: "keep", text: trimmed, reason: null };
}

function createMeetingHallucinationGuard(initialOptions = {}) {
  let configuredLanguages = Array.isArray(initialOptions.languages)
    ? [...initialOptions.languages]
    : [];
  let cachedDictionaryTerms = Array.isArray(initialOptions.dictionaryTerms)
    ? [...initialOptions.dictionaryTerms]
    : null;
  let dictionarySet = normalizeDictionarySet(cachedDictionaryTerms);

  // Per-source map: bucketIndex (floor(ms / 100)) -> { rms, active }
  const activityBySource = new Map();

  // Dynamic auto-language script statistics over confirmed turns.
  const scriptCounts = new Map();
  let unmatchedLetters = 0;
  let confirmedTurns = 0;
  let confirmedWords = 0;
  let cachedInferredPattern = null;

  const getBucketMap = (source) => {
    let map = activityBySource.get(source);
    if (!map) {
      map = new Map();
      activityBySource.set(source, map);
    }
    return map;
  };

  const recordAudioActivity = (source, startMs, endMs, rms, peak = rms) => {
    if (!source || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return;
    }
    const safeRms = Number.isFinite(rms) ? Math.max(0, rms) : 0;
    const safePeak = Number.isFinite(peak) ? Math.max(0, peak) : safeRms;
    const active = safeRms >= AUDIBLE_BUCKET_RMS_FLOOR || safePeak >= AUDIBLE_BUCKET_PEAK_FLOOR;
    const map = getBucketMap(source);
    const firstBucket = Math.floor(startMs / ACTIVITY_BUCKET_MS);
    const lastBucket = Math.floor((endMs - 1) / ACTIVITY_BUCKET_MS);
    for (let b = firstBucket; b <= lastBucket; b++) {
      const existing = map.get(b);
      if (existing) {
        if (safeRms > existing.rms) existing.rms = safeRms;
        if (active) existing.active = true;
      } else {
        map.set(b, { rms: safeRms, active });
      }
    }
    const cutoffBucket = lastBucket - Math.ceil(ACTIVITY_RETENTION_MS / ACTIVITY_BUCKET_MS);
    if (map.size > Math.ceil(ACTIVITY_RETENTION_MS / ACTIVITY_BUCKET_MS) + 200) {
      for (const key of map.keys()) {
        if (key < cutoffBucket) map.delete(key);
        else break;
      }
    }
  };

  const getAudioTelemetry = (source, startMs, endMs) => {
    if (!source || !Number.isFinite(startMs)) return null;
    const map = activityBySource.get(source);
    if (!map || map.size === 0) return null;
    const safeEnd = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 1000;
    const firstBucket = Math.floor((startMs - ACTIVITY_WINDOW_PAD_MS) / ACTIVITY_BUCKET_MS);
    const lastBucket = Math.floor((safeEnd + ACTIVITY_WINDOW_PAD_MS) / ACTIVITY_BUCKET_MS);
    let observedBuckets = 0;
    let activeBuckets = 0;
    let maxRms = 0;
    for (let b = firstBucket; b <= lastBucket; b++) {
      const entry = map.get(b);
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

  const observeConfirmedText = (text) => {
    const words = countWords(text);
    if (words < 2) return;
    confirmedTurns += 1;
    confirmedWords += words;
    for (const letter of text.match(LETTER) ?? []) {
      let matched = false;
      for (const { script, pattern } of SCRIPT_DETECTORS) {
        if (pattern.test(letter)) {
          scriptCounts.set(script, (scriptCounts.get(script) || 0) + 1);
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
      let matchedLetters = 0;
      for (const count of scriptCounts.values()) matchedLetters += count;
      const totalLetters = matchedLetters + unmatchedLetters;
      if (totalLetters > 0) {
        if (unmatchedLetters / totalLetters >= SCRIPT_INFERENCE_MIN_SHARE) {
          cachedInferredPattern = null;
          return;
        }
        const activeScripts = new Set(["Latin", "Common"]);
        for (const [script, count] of scriptCounts.entries()) {
          if (count / totalLetters >= SCRIPT_INFERENCE_MIN_SHARE) {
            activeScripts.add(script);
          }
        }
        if (activeScripts.has("Hiragana") || activeScripts.has("Katakana")) {
          activeScripts.add("Han");
          activeScripts.add("Hiragana");
          activeScripts.add("Katakana");
        }
        if (activeScripts.has("Hangul")) {
          activeScripts.add("Han");
        }
        if (matchedLetters > 0) {
          cachedInferredPattern = new RegExp(
            `[${[...activeScripts].map((s) => `\\p{Script_Extensions=${s}}`).join("")}]`,
            "u"
          );
        }
      }
    }
  };

  const evaluateFinal = (rawText, meta = {}) => {
    const languages = Array.isArray(meta.languages) ? meta.languages : configuredLanguages;
    const endMs = meta.endMs ?? meta.endTimestamp ?? null;
    const hasBoundedWindow =
      Number.isFinite(meta.startMs) && Number.isFinite(endMs) && endMs > meta.startMs;
    const boundsUncertain = meta.timestampIsSpeechStart === false || !hasBoundedWindow;
    const rawTelemetry = meta.audioTelemetry ?? getAudioTelemetry(meta.source, meta.startMs, endMs);
    const audioTelemetry =
      rawTelemetry && !meta.audioTelemetry && boundsUncertain
        ? { ...rawTelemetry, boundsUncertain: true }
        : rawTelemetry;
    const allowNoLocalSpeechDrop =
      meta.allowNoLocalSpeechDrop !== false &&
      meta.timestampIsSpeechStart !== false &&
      !audioTelemetry?.boundsUncertain;
    const activeDictionarySet =
      meta.dictionaryTerms == null || sameTermList(meta.dictionaryTerms, cachedDictionaryTerms)
        ? dictionarySet
        : normalizeDictionarySet(meta.dictionaryTerms);
    const decision = evaluateMeetingTranscript(rawText, {
      languages,
      avgLogprob: meta.avgLogprob,
      audioTelemetry,
      allowNoLocalSpeechDrop,
      dictionarySet: activeDictionarySet,
      inferredScriptPattern: !languages.length ? cachedInferredPattern : null,
    });
    if (decision.action !== "drop") {
      observeConfirmedText(decision.text);
    }
    return decision;
  };

  const reset = (nextOptions = {}) => {
    configuredLanguages = Array.isArray(nextOptions.languages) ? [...nextOptions.languages] : [];
    cachedDictionaryTerms = Array.isArray(nextOptions.dictionaryTerms)
      ? [...nextOptions.dictionaryTerms]
      : null;
    dictionarySet = normalizeDictionarySet(cachedDictionaryTerms);
    activityBySource.clear();
    scriptCounts.clear();
    unmatchedLetters = 0;
    confirmedTurns = 0;
    confirmedWords = 0;
    cachedInferredPattern = null;
  };

  return {
    recordAudioActivity,
    getAudioTelemetry,
    evaluateFinal,
    reset,
  };
}

module.exports = {
  fragmentFilterLanguages,
  isWrongScriptFragment,
  evaluateMeetingTranscript,
  inspectRepetitionLoop,
  createMeetingHallucinationGuard,
};
