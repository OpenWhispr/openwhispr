// Custom-dictionary bias for the local Whisper paths that run in the main
// process (file upload / CLI, history retranscribe, dictation live preview).
// Dictation itself builds its prompt in the renderer (audioManager); this
// mirrors its tiering and echo recovery from the main-process dictionary so
// the other paths stay consistent (#3117).

const { dictionaryWordKey } = require("../utils/dictionaryWordKey");

// Same gain threshold as audioManager's local recovery: a retry that only
// splits one dictionary word into two ("OpenWhispr" -> "Open Whisper") is the
// same utterance without bias, not rescued multi-word speech.
const MIN_UNIQUE_WORD_GAIN = 2;

const loadCap = () => import("../utils/dictionaryPromptCap.js");
const loadEcho = () => import("../utils/dictionaryEchoFilter.js");

function normalizeTiers(dictionary) {
  if (!Array.isArray(dictionary)) return [];
  const rawTiers = dictionary.some((entry) => Array.isArray(entry)) ? dictionary : [dictionary];
  const seen = new Set();
  return rawTiers.map((tier) => {
    if (!Array.isArray(tier)) return [];
    const kept = [];
    for (const term of tier) {
      if (typeof term !== "string") continue;
      const trimmed = term.trim();
      if (!trimmed) continue;
      const key = dictionaryWordKey(trimmed);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(trimmed);
    }
    return kept;
  });
}

// Per-segment text (meeting chunks) would still hold what was stripped, so a
// changed result goes without it.
function withText({ segments: _segments, ...result }, text) {
  return { ...result, text };
}

function omitInitialPrompt(options) {
  if (!options || !("initialPrompt" in options)) return options;
  const { initialPrompt: _ignored, ...rest } = options;
  return rest;
}

async function buildPromptSpec(dictionary) {
  const tiers = normalizeTiers(dictionary);
  if (!tiers.some((tier) => tier.length > 0)) return null;
  const {
    selectDictionaryPromptTiers,
    joinDictionaryPromptTiers,
    WHISPER_DECODER_PROMPT_CHARS,
    PROMPT_HEAD_TERMS,
  } = await loadCap();
  const kept = selectDictionaryPromptTiers(tiers, Infinity, {
    sharedChars: WHISPER_DECODER_PROMPT_CHARS,
    totalTerms: PROMPT_HEAD_TERMS,
  });
  const prompt = joinDictionaryPromptTiers(kept);
  if (!prompt) return null;
  const personalPrompt = kept[0]?.length ? kept[0].join(", ") : null;
  const echoPrompts =
    personalPrompt && personalPrompt !== prompt ? [prompt, personalPrompt] : [prompt];
  return {
    prompt,
    echoPrompts,
    dictionaryWords: kept.flat(),
  };
}

// The initialPrompt for a Whisper decode, or null for an empty dictionary.
// Accepts either a flat string[] (personal words) or priority tiers
// [personal, space, workspace]; personal words sit at the tail where
// whisper.cpp's 223-token prompt window reads.
async function buildLocalWhisperDictionaryPrompt(dictionary) {
  return (await buildPromptSpec(dictionary))?.prompt ?? null;
}

// Decodes with the dictionary as initialPrompt. If Whisper recites the prompt
// instead of speech (common on short, quiet, or VAD-stripped audio), `onEcho`
// decides:
//   "retry"   - decode again without the prompt or VAD (file / retranscribe)
//   "discard" - return an empty successful result (live preview)
async function transcribeWithDictionary(
  whisperManager,
  audio,
  options,
  dictionary,
  { onEcho = "retry" } = {}
) {
  if (onEcho !== "retry" && onEcho !== "discard") {
    throw new RangeError(`Unsupported onEcho mode: ${onEcho}`);
  }

  // A caller that already chose a non-empty prompt keeps it untouched.
  const hasCallerPrompt =
    typeof options?.initialPrompt === "string" && options.initialPrompt.trim().length > 0;
  if (hasCallerPrompt) return whisperManager.transcribeLocalWhisper(audio, options);

  const baseOptions = omitInitialPrompt(options);
  const spec = await buildPromptSpec(dictionary);
  if (!spec) return whisperManager.transcribeLocalWhisper(audio, baseOptions);

  const result = await whisperManager.transcribeLocalWhisper(audio, {
    ...baseOptions,
    initialPrompt: spec.prompt,
  });
  if (options?.signal?.aborted) return result;
  if (!result?.success || typeof result.text !== "string" || !result.text.trim()) return result;

  const {
    matchesDictionaryPrompt,
    analyzeDictionaryPromptFragment,
    isSingleKeytermUtterance,
    stripTrailingDictionaryEcho,
  } = await loadEcho();

  const matchesEcho = (text) =>
    spec.echoPrompts.some((prompt) => matchesDictionaryPrompt(text, prompt));
  const strictEcho = matchesEcho(result.text);
  const singleTerm = isSingleKeytermUtterance(result.text, spec.dictionaryWords);
  const fragment = analyzeDictionaryPromptFragment(result.text, spec.prompt);
  const isFragmentEcho = !strictEcho && fragment.isPromptFragment;

  if (onEcho === "discard") {
    if ((strictEcho && !singleTerm) || fragment.isPromptFragment) {
      return withText(result, "");
    }
    const stripped = stripTrailingDictionaryEcho(result.text, spec.prompt, spec.dictionaryWords);
    return stripped === result.text ? result : withText(result, stripped);
  }

  if (strictEcho || isFragmentEcho) {
    const retry = await whisperManager.transcribeLocalWhisper(audio, {
      ...baseOptions,
      vadEnabled: false,
    });
    if (options?.signal?.aborted) return retry;

    const retryText = retry?.success && typeof retry.text === "string" ? retry.text : "";
    const hasRetryText = Boolean(retryText.trim());

    if (strictEcho && singleTerm) {
      if (!hasRetryText) return retry;
      const retryAnalysis = analyzeDictionaryPromptFragment(retryText, spec.prompt);
      if (retryAnalysis.uniqueWordCount >= fragment.uniqueWordCount + MIN_UNIQUE_WORD_GAIN) {
        return retry;
      }
      return result;
    }

    if (isFragmentEcho) {
      if (!hasRetryText) return retry;
      const retryAnalysis = analyzeDictionaryPromptFragment(retryText, spec.prompt);
      const retryStillEcho = matchesEcho(retryText) || retryAnalysis.isPromptFragment;
      const minGain = fragment.hasRepeatedWords ? 1 : MIN_UNIQUE_WORD_GAIN;
      if (!retryStillEcho && retryAnalysis.uniqueWordCount >= fragment.uniqueWordCount + minGain) {
        return retry;
      }
      return result;
    }

    return retry;
  }

  const stripped = stripTrailingDictionaryEcho(result.text, spec.prompt, spec.dictionaryWords);
  return stripped === result.text ? result : withText(result, stripped);
}

module.exports = { buildLocalWhisperDictionaryPrompt, transcribeWithDictionary };
