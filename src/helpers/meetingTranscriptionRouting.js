import { normalizeBaseUrl } from "../config/constants.ts";
import { isTermLikeSharedWord } from "../utils/dictionaryTermShape.js";
import { resolveSarvamMode, sarvamKeyterms } from "../utils/sarvam.js";
import { getProviderLanguageHint } from "../utils/languageSupport.ts";
import { isSecureHttpEndpoint, withHttpsScheme } from "../utils/urlUtils.ts";

const MAX_MEETING_TITLE_KEYTERMS = 12;
const DISALLOWED_RAW_TITLE_CHARS = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u;
const TITLE_SEGMENT_SPLIT_RE =
  /\s*(?:[|/,;\uFF0C\u3001\u060C\uFF1B\u3002()[\]<>•·]|[:\uFF1A—–+&]|\s[-–—]\s)\s*/u;
const TITLE_CONNECTOR_SPLIT_RE =
  /\s+\b(?:with|between|and|vs\.?|versus|for|about|regarding)\b\s+/iu;
const TITLE_NOISE_TOKEN_RE =
  /https?:\/\/\S+|\S+@\S+|\b(?:1[:\-]1|1-on-1|one-on-one)\b|\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d{1,2}(?::\d{2})\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b/giu;
const TITLE_EDGE_PUNCTUATION_RE = /^['"“”‘’#*~_.\-–—?!\s]+|['"“”‘’#*~_.\-–—?!\s]+$/gu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TWO_LETTERS_RE = /\p{L}.*\p{L}/u;

const EDGE_BOILERPLATE_WORDS = new Set([
  "a",
  "an",
  "at",
  "bi-weekly",
  "biweekly",
  "by",
  "call",
  "calls",
  "catch-up",
  "catchup",
  "chat",
  "check-in",
  "checkin",
  "daily",
  "external",
  "from",
  "fw",
  "fwd",
  "huddle",
  "in",
  "internal",
  "meeting",
  "meetings",
  "monthly",
  "of",
  "on",
  "quarterly",
  "quick",
  "re",
  "recurring",
  "regular",
  "short",
  "stand-up",
  "standup",
  "sync",
  "the",
  "to",
  "touch-base",
  "touchbase",
  "weekly",
]);

// Covers every UI locale's untitled note/event defaults plus generic standalone labels.
const GENERIC_STANDALONE_TITLES = new Set([
  "all hands",
  "all-hands",
  "call",
  "chat",
  "chat sem título",
  "chat senza titolo",
  "chat sin título",
  "conversation sans titre",
  "debrief",
  "discussion",
  "evento sem título",
  "evento senza titolo",
  "evento sin título",
  "événement sans titre",
  "follow up",
  "follow-up",
  "followup",
  "interview",
  "intro",
  "introduction",
  "kick-off",
  "kickoff",
  "meeting",
  "meetings",
  "new note",
  "nota sem título",
  "nota senza titolo",
  "nota sin título",
  "note",
  "note sans titre",
  "notes",
  "office hours",
  "ohne titel",
  "planning",
  "prep",
  "retro",
  "retrospective",
  "review",
  "sans titre",
  "sem título",
  "senza titolo",
  "session",
  "sin título",
  "status",
  "sync",
  "team",
  "town hall",
  "unbenannt",
  "unbenannte notiz",
  "unbenannter chat",
  "unbenanntes ereignis",
  "untitled",
  "untitled chat",
  "untitled event",
  "untitled meeting",
  "untitled note",
  "update",
  "updates",
  "без названия",
  "без назви",
  "заметка без названия",
  "нотатка без назви",
  "подія без назви",
  "чат без названия",
  "чат без назви",
  "بدون عنوان",
  "بلا عنوان",
  "حدث بدون عنوان",
  "محادثة بلا عنوان",
  "ملاحظة بدون عنوان",
  "无标题",
  "无标题事件",
  "无标题笔记",
  "未命名",
  "未命名对话",
  "未命名對話",
  "未命名筆記",
  "無標題",
  "無標題事件",
  "無標題筆記",
  "無題",
  "無題のイベント",
  "無題のチャット",
  "無題のノート",
  "제목 없는 노트",
]);

function cleanTitleCandidate(rawSegment) {
  const withoutNoise = rawSegment
    .replace(TITLE_NOISE_TOKEN_RE, " ")
    .replace(TITLE_EDGE_PUNCTUATION_RE, "")
    .trim();
  if (!withoutNoise) return "";
  const tokens = withoutNoise.split(/\s+/u);
  while (tokens.length > 0 && EDGE_BOILERPLATE_WORDS.has(tokens[0].toLowerCase())) {
    tokens.shift();
  }
  while (tokens.length > 0 && EDGE_BOILERPLATE_WORDS.has(tokens.at(-1).toLowerCase())) {
    tokens.pop();
  }
  const candidate = tokens.join(" ").replace(TITLE_EDGE_PUNCTUATION_RE, "").trim();
  if (!candidate) return "";
  if (GENERIC_STANDALONE_TITLES.has(candidate.toLowerCase())) return "";
  if (!TWO_LETTERS_RE.test(candidate) && !CJK_CHAR_RE.test(candidate)) return "";
  if (!isTermLikeSharedWord(candidate)) return "";
  return candidate;
}

export function extractMeetingTitleKeyterms(title) {
  if (typeof title !== "string") return [];
  if (DISALLOWED_RAW_TITLE_CHARS.test(title)) return [];
  const trimmed = title.trim();
  if (!trimmed || GENERIC_STANDALONE_TITLES.has(trimmed.toLowerCase())) return [];

  const normalized = trimmed.replace(TITLE_NOISE_TOKEN_RE, " ");
  const seen = new Set();
  const terms = [];
  for (const segment of normalized.split(TITLE_SEGMENT_SPLIT_RE)) {
    if (!segment) continue;
    for (const part of segment.split(TITLE_CONNECTOR_SPLIT_RE)) {
      const cleaned = cleanTitleCandidate(part);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(cleaned);
      if (terms.length >= MAX_MEETING_TITLE_KEYTERMS) return terms;
    }
  }
  return terms;
}

// Note recording only offers providers the main process will actually run:
// meeting prepare/start check ALLOWED_MEETING_PROVIDERS (derived from the
// streaming client table in meetingStreamingProviders.js) and reject anything
// else with no user-visible message. The closure is pinned by
// test/helpers/meetingStreamingProviders.test.js.
export const MEETING_STREAMING_PROVIDER_IDS = [
  "openai",
  "assemblyai",
  "deepgram",
  "gemini",
  "corti",
  "tinfoil",
  "zoom",
  "sarvam",
  "elevenlabs",
];

export function filterMeetingStreamingProviders(providers) {
  return providers.filter((provider) => MEETING_STREAMING_PROVIDER_IDS.includes(provider.id));
}

const DEFAULT_MANAGED_PROVIDER = {
  id: "openai",
  models: [{ id: "gpt-4o-mini-transcribe", default: true }],
};

export function mergeMeetingKeyterms(
  keyterms,
  attendeeNames,
  { personalCount = null, cap = Infinity, meetingTitle = undefined } = {}
) {
  const baseList = Array.isArray(keyterms) ? keyterms : [];
  const validAttendees = Array.isArray(attendeeNames)
    ? attendeeNames
        .map((raw) => (typeof raw === "string" ? raw.trim() : ""))
        .filter((name) => name.length > 0 && !name.includes("@"))
    : [];
  const titleTerms = extractMeetingTitleKeyterms(meetingTitle);
  const meetingTerms = [...validAttendees, ...titleTerms];

  if (cap <= 0) return [];

  if (personalCount === null) {
    const seen = new Set();
    const merged = [];
    for (const list of [baseList, meetingTerms]) {
      for (const raw of list) {
        const term = typeof raw === "string" ? raw.trim() : "";
        if (!term) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(term);
        if (merged.length >= cap) return merged;
      }
    }
    return merged;
  }

  const dedupeTerms = (list) => {
    const seenLocal = new Set();
    const out = [];
    for (const raw of list) {
      const word = typeof raw === "string" ? raw.trim() : "";
      if (!word) continue;
      const key = word.toLowerCase();
      if (seenLocal.has(key)) continue;
      seenLocal.add(key);
      out.push(word);
    }
    return out;
  };

  const splitAt = Math.max(0, personalCount);
  const personal = dedupeTerms(baseList.slice(0, splitAt));
  const uniqueMeetingTerms = dedupeTerms(meetingTerms);
  const keptMeetingTerms = Number.isFinite(cap)
    ? uniqueMeetingTerms.slice(0, cap)
    : uniqueMeetingTerms;

  const meetingTermKeys = new Set(keptMeetingTerms.map((term) => term.toLowerCase()));
  let nonMeetingPersonalSlots = Number.isFinite(cap)
    ? Math.max(0, cap - keptMeetingTerms.length)
    : Infinity;
  const keptPersonal = [];
  for (let i = personal.length - 1; i >= 0; i--) {
    const word = personal[i];
    if (meetingTermKeys.has(word.toLowerCase())) {
      keptPersonal.push(word);
    } else if (nonMeetingPersonalSlots > 0) {
      keptPersonal.push(word);
      nonMeetingPersonalSlots -= 1;
    }
  }
  keptPersonal.reverse();

  const seen = new Set();
  const result = [];
  const pushUnique = (raw) => {
    const word = typeof raw === "string" ? raw.trim() : "";
    if (!word) return;
    const key = word.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(word);
  };
  for (const word of keptPersonal) pushUnique(word);
  for (const term of keptMeetingTerms) pushUnique(term);
  for (const word of baseList.slice(splitAt)) {
    if (result.length >= cap) break;
    pushUnique(word);
  }
  return result.length > cap ? result.slice(0, cap) : result;
}

const resolveModel = (provider, selectedModel) => {
  const models = Array.isArray(provider.models) ? provider.models : [];
  return (
    models.find((model) => model.id === selectedModel)?.id ??
    models.find((model) => model.default || model.id === provider.defaultModel)?.id ??
    models[0]?.id ??
    provider.model ??
    provider.defaultModel
  );
};

export function resolveMeetingLocalModel({
  localProvider,
  whisperModel,
  parakeetModel,
  cohereModel,
}) {
  if (localProvider === "nvidia") return parakeetModel || "parakeet-tdt-0.6b-v3";
  if (localProvider === "cohere") return cohereModel || "cohere-transcribe-03-2026";
  return whisperModel || "base";
}

const BYOK_KEYTERM_PROVIDER_IDS = new Set([
  "deepgram",
  "assemblyai",
  "zoom",
  "openai",
  "gemini",
  "tinfoil",
]);

export function resolveMeetingTranscriptionOptions({
  transcriptionMode,
  language,
  localProvider,
  whisperModel,
  parakeetModel,
  cohereModel,
  selectedProvider,
  selectedModel,
  remoteTranscriptionUrl,
  remoteTranscriptionModel,
  byokProviders,
  managedProviders,
  sarvamMode,
  cortiEnvironment,
  cortiTenant,
  keyterms,
  attendeeNames = undefined,
  meetingTitle = undefined,
}) {
  const mergedKeyterms =
    attendeeNames?.length || meetingTitle
      ? mergeMeetingKeyterms(keyterms, attendeeNames, { meetingTitle })
      : keyterms;

  if (transcriptionMode === "local") {
    return {
      provider: "local",
      localProvider,
      localModel: resolveMeetingLocalModel({
        localProvider,
        whisperModel,
        parakeetModel,
        cohereModel,
      }),
      language,
    };
  }

  if (transcriptionMode === "openwhispr") {
    const provider = managedProviders?.[0] ?? DEFAULT_MANAGED_PROVIDER;
    const model = resolveModel(provider, selectedModel);
    const managedKeyterms =
      provider.id === "sarvam"
        ? model === "saaras:v4"
          ? sarvamKeyterms(mergedKeyterms)
          : undefined
        : mergedKeyterms;
    return {
      provider: `${provider.id}-realtime`,
      model,
      mode: "openwhispr",
      language: getProviderLanguageHint(provider.id, language),
      ...(managedKeyterms?.length ? { keyterms: managedKeyterms } : {}),
    };
  }

  if (transcriptionMode === "self-hosted") {
    const rawUrl = typeof remoteTranscriptionUrl === "string" ? remoteTranscriptionUrl.trim() : "";
    if (!rawUrl) {
      throw new Error("missingSelfHostedUrl");
    }
    const baseUrl = withHttpsScheme(rawUrl);
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized || !isSecureHttpEndpoint(normalized)) {
      throw new Error("invalidSelfHostedUrl");
    }
    const model =
      typeof remoteTranscriptionModel === "string" ? remoteTranscriptionModel.trim() : "";
    return {
      provider: "self-hosted",
      mode: "self-hosted",
      baseUrl,
      model,
      language: getProviderLanguageHint("self-hosted", language),
    };
  }

  if (transcriptionMode !== "providers") {
    throw new Error(`Unsupported Note Recording transcription mode: ${transcriptionMode}`);
  }

  const provider = byokProviders.find((candidate) => candidate.id === selectedProvider);
  if (!provider) {
    throw new Error(
      selectedProvider ? `unsupportedProvider:${selectedProvider}` : "noProviderSelected"
    );
  }

  const options = {
    provider: `${provider.id}-realtime`,
    model: resolveModel(provider, selectedModel),
    mode: "byok",
    language: getProviderLanguageHint(provider.id, language),
  };

  if (provider.id === "corti") {
    return {
      ...options,
      environment: cortiEnvironment,
      tenant: cortiTenant,
      keyterms: mergedKeyterms,
    };
  }

  if (provider.id === "sarvam")
    return {
      ...options,
      sarvamMode: resolveSarvamMode(sarvamMode),
      ...(options.model === "saaras:v4" && { keyterms: sarvamKeyterms(mergedKeyterms) }),
    };
  // ElevenLabs takes the dictionary as keyterms on the socket it opens.
  if (provider.id === "elevenlabs") return { ...options, keyterms: mergedKeyterms };

  if (BYOK_KEYTERM_PROVIDER_IDS.has(provider.id) && mergedKeyterms?.length) {
    return { ...options, keyterms: mergedKeyterms };
  }

  return options;
}
