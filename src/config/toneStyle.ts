// Tone & Style: the tone dictation cleanup writes in, picked per kind of app.
// Category and tone values are the ones openwhispr-api's /api/reason accepts
// (`appCategory`, `tone`); main's toneAppCategories.js returns the same categories.

import { normalizeSiteHost } from "../utils/siteHost.js";

export const TONE_APP_CATEGORIES = ["personal", "work", "email", "other"] as const;
export type ToneAppCategory = (typeof TONE_APP_CATEGORIES)[number];

export type DictationTone = "formal" | "casual" | "very_casual" | "excited";

export const ALL_DICTATION_TONES: readonly DictationTone[] = [
  "formal",
  "casual",
  "very_casual",
  "excited",
];

export const TONE_OPTIONS: Record<ToneAppCategory, readonly DictationTone[]> = {
  personal: ["formal", "casual", "very_casual"],
  work: ["formal", "casual", "excited"],
  email: ["formal", "casual", "excited"],
  other: ["formal", "casual", "excited"],
};

export type ToneStyles = Record<ToneAppCategory, DictationTone>;

// The design's preselected picks.
export const DEFAULT_TONE_STYLES: ToneStyles = {
  personal: "casual",
  work: "formal",
  email: "formal",
  other: "formal",
};

// Words dictated before the setup dialog opens by itself on Home.
export const TONE_STYLE_PROMPT_MIN_WORDS = 70;

export const MAX_CUSTOM_STYLE_LENGTH = 500;
export const MAX_APP_RULES = 100;

export const POPULAR_RULE_WEBSITES = [
  "mail.google.com",
  "docs.google.com",
  "notion.so",
  "linkedin.com",
  "slack.com",
  "github.com",
  "linear.app",
  "x.com",
] as const;

const POPULAR_RULE_APP_NAMES: readonly string[] = [
  "slack",
  "messages",
  "mail",
  "cursor",
  "visual studio code",
  "notion",
  "whatsapp",
  "discord",
  "microsoft outlook",
  "microsoft teams",
  "notes",
  "telegram",
  "obsidian",
  "linear",
  "zoom",
  "zoom.us",
  "google chrome",
  "safari",
  "arc",
  "claude",
  "chatgpt",
  "superhuman",
  "spark",
  "xcode",
  "warp",
  "iterm",
  "figma",
];

const SYSTEM_UTILITY_APP_NAMES = new Set<string>([
  "activity monitor",
  "airport utility",
  "app store",
  "audio midi setup",
  "bluetooth file exchange",
  "boot camp assistant",
  "colorsync utility",
  "console",
  "digital color meter",
  "disk utility",
  "font book",
  "grapher",
  "keychain access",
  "migration assistant",
  "print center",
  "screen sharing",
  "screenshot",
  "script editor",
  "system information",
  "system preferences",
  "system settings",
  "time machine",
  "voiceover utility",
]);

const POPULAR_RULE_APP_RANK = new Map(
  POPULAR_RULE_APP_NAMES.map((name, index) => [name, index] as const)
);

/**
 * Ranks installed apps for the empty-query picker so common communication, writing,
 * and coding apps appear first and OS system utilities fall to the end.
 */
export function rankInstalledRuleApps<T extends { name: string }>(apps: readonly T[]): T[] {
  const rank = (name: string): number => {
    const normalized = name.trim().toLowerCase();
    const popularIndex = POPULAR_RULE_APP_RANK.get(normalized);
    if (popularIndex !== undefined) return popularIndex;
    if (SYSTEM_UTILITY_APP_NAMES.has(normalized)) return 2000;
    return 1000;
  };
  return [...apps].sort((a, b) => {
    const diff = rank(a.name) - rank(b.name);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
}

export type AppRuleMatchKind = "app" | "site";

export interface AppRuleMatch {
  kind: AppRuleMatchKind;
  /** macOS bundleId, Windows exeName, or Linux wmClass/appId. */
  appId?: string;
  /** Human-readable app name (also used as fallback token match). */
  appName?: string;
  /** Normalized host for browser matching (e.g. "github.com", "atlassian.net"). */
  urlHost?: string;
}

export type AppRuleStyle =
  | { mode: "inherit" }
  | { mode: "preset"; tone: DictationTone }
  | { mode: "custom"; instruction: string }
  | { mode: "raw" };

export interface AppRuleOverrides {
  language?: string;
  /** "off" disables translation; a language code translates to that target. */
  translationTarget?: string;
  autoPaste?: boolean;
  keepInClipboard?: boolean;
}

export interface AppDictationRule {
  id: string;
  enabled: boolean;
  name: string;
  match: AppRuleMatch;
  style: AppRuleStyle;
  overrides?: AppRuleOverrides;
}

/** Minimal rule descriptor sent to main process so raw window titles stay in main. */
export interface AppRuleMatcherDescriptor {
  id: string;
  match: AppRuleMatch;
}

export interface DictationTargetResolution {
  appCategory: ToneAppCategory;
  matchedRuleId: string | null;
}

/** What one dictation's cleanup is told: the app's category and the tone/style picked for it. */
export interface DictationToneStyle {
  appCategory: ToneAppCategory;
  tone?: DictationTone;
  customStyle?: string;
  /** True when explicitly produced by an app/website rule (wins over global custom cleanup prompt). */
  fromAppRule?: boolean;
}

function normalizeRuleMatch(raw: unknown): AppRuleMatch | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind === "site") {
    const urlHost = normalizeSiteHost(candidate.urlHost);
    if (!urlHost) return null;
    return { kind: "site", urlHost };
  }
  if (candidate.kind === "app") {
    const appId = typeof candidate.appId === "string" ? candidate.appId.trim().slice(0, 200) : "";
    const appName =
      typeof candidate.appName === "string" ? candidate.appName.trim().slice(0, 120) : "";
    if (!appId && !appName) return null;
    return {
      kind: "app",
      ...(appId ? { appId } : {}),
      ...(appName ? { appName } : {}),
    };
  }
  return null;
}

function normalizeRuleStyle(raw: unknown): AppRuleStyle {
  if (!raw || typeof raw !== "object") return { mode: "inherit" };
  const candidate = raw as Record<string, unknown>;
  if (candidate.mode === "raw") return { mode: "raw" };
  if (
    candidate.mode === "preset" &&
    typeof candidate.tone === "string" &&
    ALL_DICTATION_TONES.includes(candidate.tone as DictationTone)
  ) {
    return { mode: "preset", tone: candidate.tone as DictationTone };
  }
  if (candidate.mode === "custom") {
    const instruction =
      typeof candidate.instruction === "string"
        ? candidate.instruction.trim().slice(0, MAX_CUSTOM_STYLE_LENGTH)
        : "";
    return instruction ? { mode: "custom", instruction } : { mode: "inherit" };
  }
  return { mode: "inherit" };
}

function normalizeRuleOverrides(raw: unknown): AppRuleOverrides | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const overrides: AppRuleOverrides = {};
  if (typeof candidate.language === "string" && candidate.language.trim()) {
    overrides.language = candidate.language.trim().slice(0, 32);
  }
  if (typeof candidate.translationTarget === "string" && candidate.translationTarget.trim()) {
    overrides.translationTarget = candidate.translationTarget.trim().slice(0, 32);
  }
  if (typeof candidate.autoPaste === "boolean") {
    overrides.autoPaste = candidate.autoPaste;
  }
  if (typeof candidate.keepInClipboard === "boolean") {
    overrides.keepInClipboard = candidate.keepInClipboard;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/** Reads stored JSON for per-app/website dictation rules, dropping malformed entries. */
export function normalizeAppRules(value: string): AppDictationRule[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const result: AppDictationRule[] = [];
  for (const item of parsed) {
    if (result.length >= MAX_APP_RULES) break;
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id.trim().slice(0, 80) : "";
    if (!id || seen.has(id)) continue;
    const match = normalizeRuleMatch(candidate.match);
    if (!match) continue;
    const fallbackName =
      match.kind === "site" ? match.urlHost || "" : match.appName || match.appId || "";
    const name =
      typeof candidate.name === "string" && candidate.name.trim()
        ? candidate.name.trim().slice(0, 120)
        : fallbackName;
    if (!name) continue;
    seen.add(id);
    const overrides = normalizeRuleOverrides(candidate.overrides);
    result.push({
      id,
      enabled: candidate.enabled !== false,
      name,
      match,
      style: normalizeRuleStyle(candidate.style),
      ...(overrides ? { overrides } : {}),
    });
  }
  return result;
}

export function toMainProcessRuleMatchers(
  rules: readonly AppDictationRule[] | undefined | null
): AppRuleMatcherDescriptor[] {
  if (!Array.isArray(rules) || rules.length === 0) return [];
  return rules.filter((rule) => rule.enabled).map((rule) => ({ id: rule.id, match: rule.match }));
}

export function findAppRuleById(
  rules: readonly AppDictationRule[] | undefined | null,
  id: string | null | undefined
): AppDictationRule | null {
  if (!id || !Array.isArray(rules)) return null;
  return rules.find((rule) => rule.id === id && rule.enabled) ?? null;
}

export function hasEnabledAppRules(rules: readonly AppDictationRule[] | undefined | null): boolean {
  return Array.isArray(rules) && rules.some((rule) => rule.enabled);
}

interface RuleOverridableSettings {
  useCleanupModel: boolean;
  preferredLanguage: string;
  useDictationTranslation: boolean;
  translationSourceLanguage: string;
  translationTargetLanguage: string;
}

/** The settings and translation choice one dictation runs with once its app's rule applies. */
export function applyAppRuleOverrides<S extends RuleOverridableSettings>(
  settings: S,
  rule: AppDictationRule | null | undefined,
  translationRequested: boolean,
  voiceAgentRequested = false
): { settings: S; translationRequested: boolean; skipCleanup: boolean } {
  if (!rule) return { settings, translationRequested, skipCleanup: false };

  const { language, translationTarget } = rule.overrides ?? {};
  const skipCleanup = rule.style.mode === "raw";
  const effective = { ...settings };
  if (language) {
    effective.preferredLanguage = language;
    effective.translationSourceLanguage = language;
  }
  if (skipCleanup) effective.useCleanupModel = false;
  if (voiceAgentRequested || translationTarget === "off") {
    return { settings: effective, translationRequested: false, skipCleanup };
  }
  if (!translationTarget) return { settings: effective, translationRequested, skipCleanup };

  effective.useDictationTranslation = true;
  effective.translationTargetLanguage = translationTarget;
  // A translation only the rule asked for is spoken in the dictation language.
  if (!translationRequested) effective.translationSourceLanguage = effective.preferredLanguage;
  return { settings: effective, translationRequested: true, skipCleanup };
}

/**
 * The languages an active rule could have this dictation transcribed in: its own,
 * or the dictation language when it turns the Translation hotkey's translation off.
 */
export function appRuleSttLanguages(
  rules: readonly AppDictationRule[] | undefined | null,
  translationRequested: boolean,
  preferredLanguage: string
): string[] {
  return (rules ?? []).flatMap(({ enabled, overrides }) => {
    if (!enabled) return [];
    if (overrides?.language) return [overrides.language];
    return translationRequested && overrides?.translationTarget === "off"
      ? [preferredLanguage]
      : [];
  });
}

export function ruleTargetKey(match: AppRuleMatch): string {
  if (match.kind === "site") return `site:${normalizeSiteHost(match.urlHost)}`;
  const key = (match.appId || match.appName || "").trim().toLowerCase();
  return `app:${key}`;
}

/** Reads the stored JSON, keeping only tones offered for each category. */
export function normalizeToneStyles(value: string): ToneStyles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  const stored = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  return Object.fromEntries(
    TONE_APP_CATEGORIES.map((category) => {
      const tone = stored[category];
      return [
        category,
        TONE_OPTIONS[category].includes(tone as DictationTone)
          ? tone
          : DEFAULT_TONE_STYLES[category],
      ];
    })
  ) as ToneStyles;
}

export function resolveDictationToneStyle(
  toneStyles: ToneStyles,
  appCategory: ToneAppCategory | null,
  matchedRule?: AppDictationRule | null,
  toneStyleEnabled = true
): DictationToneStyle | null {
  const category = appCategory ?? "other";
  if (matchedRule) {
    if (matchedRule.style.mode === "raw") return null;
    if (matchedRule.style.mode === "preset") {
      return { appCategory: category, tone: matchedRule.style.tone, fromAppRule: true };
    }
    if (matchedRule.style.mode === "custom" && matchedRule.style.instruction.trim()) {
      return {
        appCategory: category,
        customStyle: matchedRule.style.instruction.trim(),
        fromAppRule: true,
      };
    }
  }
  if (!toneStyleEnabled) return null;
  return { appCategory: category, tone: toneStyles[category] };
}
