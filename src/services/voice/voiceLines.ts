// What the call itself says, in the language it speaks. That language is the
// call's own setting, separate from the UI language, and includes Hindi, which
// isn't a UI locale, so these lines live here rather than in the locale files.
// The Hindi lines avoid first-person verbs, which would mark the speaker's gender.

import { isVoiceStopCommand } from "../../helpers/desktop/voiceStop.mjs";
import type { InteractionQuestion } from "../../types/agentInteractions";
import type { SpokenLanguage } from "./types";

export type { SpokenLanguage };
type ToolFiller = "web" | "notes" | "calendar" | "openTarget" | "desktop" | "other";

interface VoiceLines {
  fillers: Record<ToolFiller, string>;
  /** Spoken once when a multi-step tool turn takes several seconds before answering. */
  stillWorking: string;
  /** Spoken when an instant desktop command finishes immediately. */
  done: string;
  preview: string;
  /** Spoken after a reply cut short for speech; the transcript has all of it. */
  moreInChat: string;
  /** Spoken when a card waits on the user that speech can't answer (a connection, a key). */
  onScreen: string;
  /** Spoken when an answer card waits on Send, which speech never presses. */
  onScreenToSend: string;
  /** Spoken when a high-risk desktop action waits on a physical click on Approve. */
  onScreenToApprove: string;
}

const LINES: Record<SpokenLanguage, VoiceLines> = {
  en: {
    fillers: {
      web: "Let me look that up.",
      notes: "Let me check your notes.",
      calendar: "Let me check your calendar.",
      openTarget: "Opening that now.",
      desktop: "On it.",
      other: "One moment.",
    },
    stillWorking: "Almost there.",
    done: "Done.",
    preview: "Preview only. Nothing changed.",
    moreInChat: "The rest is in the chat.",
    onScreen: "It's on your screen.",
    onScreenToSend: "It's on your screen. Review it, then press Send.",
    onScreenToApprove: "It's on your screen. Review it, then click Approve.",
  },
  hi: {
    fillers: {
      web: "इंटरनेट पर देखते हैं।",
      notes: "आपके नोट्स देखते हैं।",
      calendar: "आपका कैलेंडर देखते हैं।",
      openTarget: "अभी खोलते हैं।",
      desktop: "देखते हैं।",
      other: "एक पल रुकिए।",
    },
    stillWorking: "बस हो रहा है।",
    done: "हो गया।",
    preview: "सिर्फ़ पूर्वावलोकन है। कोई बदलाव नहीं हुआ।",
    moreInChat: "बाकी जवाब चैट में है।",
    onScreen: "यह आपकी स्क्रीन पर है।",
    onScreenToSend: "यह आपकी स्क्रीन पर है। देखकर सेंड दबाइए।",
    onScreenToApprove: "यह आपकी स्क्रीन पर है। देखकर अप्रूव दबाइए।",
  },
  es: {
    fillers: {
      web: "Déjame buscarlo.",
      notes: "Déjame revisar tus notas.",
      calendar: "Déjame revisar tu calendario.",
      openTarget: "Abriéndolo ahora.",
      desktop: "En ello.",
      other: "Un momento.",
    },
    stillWorking: "Ya casi.",
    done: "Listo.",
    preview: "Solo vista previa. No se hizo ningún cambio.",
    moreInChat: "El resto está en el chat.",
    onScreen: "Está en tu pantalla.",
    onScreenToSend: "Está en tu pantalla. Revísalo y haz clic en Enviar.",
    onScreenToApprove: "Está en tu pantalla. Revísalo y haz clic en Aprobar.",
  },
  fr: {
    fillers: {
      web: "Je fais une recherche.",
      notes: "Je regarde vos notes.",
      calendar: "Je regarde votre agenda.",
      openTarget: "Je l'ouvre.",
      desktop: "Je m'en occupe.",
      other: "Un instant.",
    },
    stillWorking: "Presque fini.",
    done: "C'est fait.",
    preview: "Aperçu uniquement. Aucun changement effectué.",
    moreInChat: "La suite est dans le chat.",
    onScreen: "C'est à l'écran.",
    onScreenToSend: "C'est à l'écran. Vérifiez-le, puis cliquez sur Envoyer.",
    onScreenToApprove: "C'est à l'écran. Vérifiez-le, puis cliquez sur Approuver.",
  },
  de: {
    fillers: {
      web: "Ich schaue kurz nach.",
      notes: "Ich sehe in deinen Notizen nach.",
      calendar: "Ich sehe in deinen Kalender.",
      openTarget: "Ich öffne das.",
      desktop: "Bin dran.",
      other: "Einen Moment.",
    },
    stillWorking: "Fast fertig.",
    done: "Erledigt.",
    preview: "Nur Vorschau. Es wurde nichts geändert.",
    moreInChat: "Der Rest steht im Chat.",
    onScreen: "Es ist auf deinem Bildschirm.",
    onScreenToSend: "Es ist auf deinem Bildschirm. Prüf es und klick dann auf Senden.",
    onScreenToApprove: "Es ist auf deinem Bildschirm. Prüf es und klick dann auf Genehmigen.",
  },
};

export const SPOKEN_LANGUAGES = Object.keys(LINES) as SpokenLanguage[];

export const isSpokenLanguage = (value: string): value is SpokenLanguage =>
  Object.hasOwn(LINES, value);

/** Every line a call may say while it works, so a session can prepare their audio. */
export function preparedLines(language: SpokenLanguage): string[] {
  const { fillers, stillWorking, done, moreInChat, onScreen, onScreenToSend, onScreenToApprove } =
    LINES[language];
  return [
    ...Object.values(fillers),
    stillWorking,
    done,
    moreInChat,
    onScreen,
    onScreenToSend,
    onScreenToApprove,
  ];
}

/** What to say while these tools run, so the wait isn't silent. */
export function toolFiller(toolNames: readonly string[], language: SpokenLanguage): string {
  const { fillers } = LINES[language];
  if (toolNames.includes("web_search")) return fillers.web;
  if (toolNames.some((name) => name === "search_notes" || name === "get_note")) {
    return fillers.notes;
  }
  if (toolNames.some((name) => name.startsWith("get_calendar"))) return fillers.calendar;
  if (toolNames.includes("open_desktop_target")) return fillers.openTarget;
  if (toolNames.includes("desktop_action") || toolNames.includes("look_at_screen")) {
    return fillers.desktop;
  }
  return fillers.other;
}

export const stillWorkingLine = (language: SpokenLanguage): string => LINES[language].stillWorking;

export const moreInChatLine = (language: SpokenLanguage): string => LINES[language].moreInChat;

export const onScreenLine = (
  language: SpokenLanguage,
  options: boolean | { awaitsSend?: boolean; awaitsApprove?: boolean } = false
): string => {
  const awaitsSend = typeof options === "boolean" ? options : Boolean(options.awaitsSend);
  const awaitsApprove = typeof options === "object" && Boolean(options.awaitsApprove);
  if (awaitsApprove) return LINES[language].onScreenToApprove;
  if (awaitsSend) return LINES[language].onScreenToSend;
  return LINES[language].onScreen;
};

export function openedTargetLine(target: string, language: SpokenLanguage): string {
  switch (language) {
    case "hi":
      return `${target} खोल दिया है।`;
    case "es":
      return `He abierto ${target}.`;
    case "fr":
      return `J'ai ouvert ${target}.`;
    case "de":
      return `Ich habe ${target} geöffnet.`;
    default:
      return `Opened ${target}.`;
  }
}

export function previewInstantActionLine(language: SpokenLanguage): string {
  return LINES[language]?.preview ?? LINES.en.preview;
}

export function completedInstantActionLine(language: SpokenLanguage): string {
  return LINES[language]?.done ?? LINES.en.done;
}

// A choice question reads out this many options at most; more are left to the screen.
const MAX_SPOKEN_OPTIONS = 4;

/** A question as the call asks it: its prompt, then its options ("A, B, or C"). */
export function questionLine(
  { prompt, options = [] }: Pick<InteractionQuestion, "prompt" | "options">,
  language: SpokenLanguage
): string {
  if (options.length === 0) return prompt;
  if (options.length > MAX_SPOKEN_OPTIONS) return `${prompt} ${LINES[language].onScreen}`;
  const labels = options.map((option) => option.label);
  return `${prompt} ${new Intl.ListFormat(language, { type: "disjunction" }).format(labels)}.`;
}

// Said alone over a reply, these stop it; any other single word ("okay",
// "please", "yeah") is a backchannel, and the reply goes on.
const STOP_WORDS = new Set(
  [
    "stop",
    "wait",
    "cancel",
    "enough",
    "quiet",
    "no",
    "para",
    "espera",
    "basta",
    "cancela",
    "calla",
    "arrête",
    "arrete",
    "attends",
    "annule",
    "stoppe",
    "non",
    "stopp",
    "warte",
    "halt",
    "abbrechen",
    "nein",
    "रुको",
    "रुकिए",
    "बस",
    "ठहरो",
    "नहीं",
  ].map((word) => word.normalize("NFC"))
);

// Syntactic continuation holdback on incomplete clauses ("Open System Settings and...").
export const DANGLING_CLAUSE_HOLD_MS = 280;
// Grace window after onToolCalls before speaking a tool filler, so fast tools and
// comma breaths cancel redundant filler chatter cleanly.
export const FILLER_GRACE_MS = 250;
// Delay after the initial tool filler before speaking a one-time progress line on long waits.
export const STILL_WORKING_FILLER_MS = 5500;

const VOCAL_BACKCHANNELS = new Set([
  "uh",
  "um",
  "hmm",
  "hm",
  "mm",
  "mhm",
  "uh-huh",
  "mm-hmm",
  "ha",
  "ah",
  "eh",
  "er",
  "oh",
]);

// Count numbers in requests like "add 11" without splitting decimals into two words.
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function interruptionWords(text: string) {
  return Array.from(segmenter.segment(text.normalize("NFC").toLowerCase()))
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment);
}

/** Pure vocalization or laugh ("uh", "mm-hmm", "ha") rather than a content word or button label. */
export function isVocalBackchannel(text: string): boolean {
  return VOCAL_BACKCHANNELS.has(interruptionWords(text).join("-"));
}

/**
 * What words said over a reply mean: nothing (a backchannel or noise), stop it,
 * or a new request. A single word is never a request on its own.
 */
export function interruptionKind(text: string): "ignore" | "stop" | "request" {
  if (isVoiceStopCommand(text)) return "stop";
  const words = interruptionWords(text);
  if (VOCAL_BACKCHANNELS.has(words.join("-"))) return "ignore";
  if (words.length >= 2) return "request";
  return words.length === 1 && STOP_WORDS.has(words[0]) ? "stop" : "ignore";
}

/** During a pause, only an explicit button target can turn a stop word into an argument. */
export function danglingInterruptionKind(previous: string, text: string) {
  if (isVocalBackchannel(text)) return "ignore";
  if (
    /^\s*(?:please\s+)?(?:click|tap|press)(?:\s+on)?(?:\s+the)?[.?!…\s]*$/iu.test(previous) &&
    /^\s*(?:cancel|no)[.?!…\s]*$/iu.test(text)
  )
    return "request";
  return interruptionKind(text) === "stop" ? "stop" : "request";
}

const WORDS: Record<Exclude<SpokenLanguage, "hi">, ReadonlySet<string>> = {
  en: new Set("the and is you to of it that your have for what this are with".split(" ")),
  es: new Set("el la los las que y es un una por para tu con no en del".split(" ")),
  fr: new Set("le la les et est vous de des un une que pour pas je avec dans".split(" ")),
  de: new Set("der die das und ist ich du nicht ein eine zu mit den dem es".split(" ")),
};
const LETTERS: Array<[RegExp, SpokenLanguage]> = [
  [/[ñ¿¡]/i, "es"],
  [/[çœèêàù]/i, "fr"],
  [/[äöüß]/i, "de"],
];

/**
 * The language a reply in Auto is written in, among those the call speaks: by
 * script, telling letters, then common words. Null when nothing tells.
 */
export function detectSpokenLanguage(text: string): SpokenLanguage | null {
  if (/[ऀ-ॿ]/.test(text)) return "hi";
  const scores = new Map<SpokenLanguage, number>();
  for (const [pattern, language] of LETTERS) {
    if (pattern.test(text)) scores.set(language, 2);
  }
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    for (const [language, words] of Object.entries(WORDS) as Array<
      [SpokenLanguage, ReadonlySet<string>]
    >) {
      if (words.has(word)) scores.set(language, (scores.get(language) ?? 0) + 1);
    }
  }
  let best: SpokenLanguage | null = null;
  let bestScore = 0;
  for (const [language, score] of scores) {
    if (score > bestScore) {
      best = language;
      bestScore = score;
    }
  }
  return best;
}

const DANGLING_END_WORDS: Record<SpokenLanguage, ReadonlySet<string>> = {
  en: new Set([
    "and",
    "or",
    "but",
    "nor",
    "because",
    "while",
    "until",
    "unless",
    "whether",
    "if",
    "the",
    "a",
    "an",
    "my",
    "your",
    "our",
    "their",
    "to",
    "for",
    "with",
    "from",
    "into",
    "onto",
    "upon",
    "between",
    "among",
    "during",
    "toward",
    "towards",
    "against",
    "under",
    "via",
  ]),
  es: new Set([
    "y",
    "e",
    "o",
    "u",
    "pero",
    "para",
    "por",
    "con",
    "sin",
    "hacia",
    "desde",
    "en",
    "de",
    "del",
    "al",
    "el",
    "la",
    "los",
    "las",
    "un",
    "una",
    "mi",
    "mis",
    "tu",
    "tus",
  ]),
  fr: new Set([
    "et",
    "ou",
    "mais",
    "pour",
    "avec",
    "sans",
    "dans",
    "sur",
    "vers",
    "chez",
    "de",
    "du",
    "des",
    "au",
    "aux",
    "le",
    "la",
    "les",
    "un",
    "une",
    "mon",
    "ma",
    "mes",
    "ton",
    "ta",
    "tes",
  ]),
  de: new Set([
    "und",
    "oder",
    "aber",
    "für",
    "mit",
    "ohne",
    "auf",
    "nach",
    "in",
    "an",
    "zu",
    "bei",
    "aus",
    "von",
    "vom",
    "zum",
    "zur",
    "beim",
    "ins",
    "ans",
    "der",
    "die",
    "das",
    "den",
    "dem",
    "des",
    "ein",
    "eine",
    "einen",
    "einem",
    "mein",
    "meine",
    "dein",
    "deine",
  ]),
  hi: new Set(["और", "या", "लेकिन"]),
};

const COMPLETE_IN_PRECEDERS = new Set([
  "zoom",
  "log",
  "sign",
  "opt",
  "check",
  "tune",
  "fill",
  "plug",
  "chip",
  "drop",
  "hang",
  "come",
  "jump",
  "join",
  "listen",
  "weigh",
  "step",
  "move",
  "me",
  "us",
  "back",
  "way",
  "it",
  "them",
  "that",
  "this",
  "all",
  "here",
]);

const DANGLING_ON_PRECEDERS = new Set(["click", "tap", "press", "focus", "hover"]);

const COMPLETE_THEN_PRECEDERS = new Set([
  "okay",
  "ok",
  "alright",
  "well",
  "now",
  "back",
  "since",
  "until",
  "by",
  "it",
  "that",
  "this",
  "you",
  "there",
  "mind",
  "good",
  "ahead",
  "fine",
  "right",
  "sure",
  "great",
]);

const WH_STRANDED_PREPOSITION_RE =
  /\b(?:what|who|whom|which|where)\b[^,;]*\b(?:for|with|from|to|at|of)\s*[.。]?\s*["'”’)\]]*$/iu;

export type DanglingClauseLanguageOption =
  SpokenLanguage | null | { language?: SpokenLanguage | null; fixedLanguage?: boolean };

/**
 * True when a committed spoken segment ends mid-clause (trailing comma/dash/ellipsis
 * or a connector/preposition/article awaiting its object) rather than a finished command.
 */
export function isDanglingSpokenClause(
  text: string,
  languageOption?: DanglingClauseLanguageOption
): boolean {
  const trimmed = text.normalize("NFC").trim();
  if (!trimmed || /[?!？！]\s*["'”’)\]]*$/u.test(trimmed)) return false;
  const words = trimmed.toLowerCase().match(/[\p{L}\p{M}'’]+/gu) ?? [];
  if (words.length < 2) return false;
  if (/(?:[,;:\u2014\u2013-]|\.{2,}|…)\s*["'”’)\]]*$/u.test(trimmed)) return true;

  const hint: { language?: SpokenLanguage | null; fixedLanguage?: boolean } =
    typeof languageOption === "string"
      ? { language: languageOption, fixedLanguage: false }
      : languageOption
        ? languageOption
        : {};
  const fallbackLang: SpokenLanguage = hint.language ?? "en";
  const lang: SpokenLanguage =
    hint.fixedLanguage && hint.language
      ? hint.language
      : (detectSpokenLanguage(trimmed) ?? fallbackLang);

  if (lang === "en" && WH_STRANDED_PREPOSITION_RE.test(trimmed)) return false;

  const last = words[words.length - 1];
  if (DANGLING_END_WORDS[lang].has(last)) return true;
  if (lang !== "en") return false;

  const prev = words[words.length - 2];
  if (last === "in") return !COMPLETE_IN_PRECEDERS.has(prev);
  if (last === "on") return DANGLING_ON_PRECEDERS.has(prev);
  if (last === "at") return prev === "look";
  if (last === "of") return prev !== "sort" && prev !== "kind";
  if (last === "then") return !COMPLETE_THEN_PRECEDERS.has(prev);
  return false;
}
