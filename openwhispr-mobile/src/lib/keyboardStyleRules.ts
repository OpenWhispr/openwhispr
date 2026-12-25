import type { KeyboardTone, ProcessingMode, UserConfig } from '@/types';
import { toApiLanguage } from './languages';
import { DEFAULT_KEYBOARD_TONE, isToneApplicable, toneLabel } from './keyboardTone';
import { translationLabel } from './keyboardTranslation';

export type PresetStyleTone = Exclude<KeyboardTone, 'default'>;

export const PRESET_STYLE_TONES: readonly PresetStyleTone[] = [
  'formal',
  'casual',
  'very_casual',
  'excited',
] as const;

export const MAX_CUSTOM_STYLE_LENGTH = 500;
export const MAX_STYLE_RULE_NAME_LENGTH = 60;
export const MAX_STYLE_RULES = 50;

export type StyleRuleStyle =
  | { mode: 'default' }
  | { mode: 'preset'; tone: PresetStyleTone }
  | { mode: 'custom'; instruction: string }
  | { mode: 'raw' };

export interface StyleRuleOverrides {
  /** Spoken language code (e.g. "es", "en-GB", or "auto"). */
  language?: string;
  /** "off" disables translation; a language code translates to that target. */
  translationTarget?: string;
}

export interface KeyboardStyleRule {
  id: string;
  name: string;
  enabled: boolean;
  style: StyleRuleStyle;
  overrides?: StyleRuleOverrides;
}

/** Compact JSON item written to the App Group for the iOS keyboard's Style menu and direct path. */
export interface KeyboardStyleRuleAppGroupItem {
  id: string;
  name: string;
  subtitle: string;
  mode: StyleRuleStyle['mode'];
  tone?: PresetStyleTone;
  customStyle?: string;
  language?: string;
  translationTarget?: string;
  translationLabel?: string;
}

export const STYLE_RULE_EXAMPLES: readonly { label: string; instruction: string }[] = [
  {
    label: 'Concise',
    instruction: 'Be brief and direct. Trim filler and keep sentences short.',
  },
  {
    label: 'Bullet points',
    instruction: 'Format key points as short, clear bullet points.',
  },
  {
    label: 'Technical',
    instruction: 'Use precise technical phrasing and keep code identifiers exact.',
  },
];

// Mirrors desktop `src/config/prompts/toneStyle.ts` so custom styles produce the same cleanup output.
export const CUSTOM_STYLE_PRIORITY_INSTRUCTION =
  'This style overrides any instruction to keep the speaker\'s tone, voice, style, wording, formality or form of address, and sets formatting, capitalization and punctuation; names, acronyms and dictionary terms keep their exact spelling and capitalization. It never changes meaning or intent, and keeps each "you" form (such as du/Sie) as spoken unless this style asks for another. Every other cleanup rule still applies.';

// Mirrors desktop's KEEP_CUSTOM_STYLE_ADDRESS, for composing and rewriting.
export const KEEP_CUSTOM_STYLE_ADDRESS =
  'Keep each "you" form already in the text (such as du/Sie) as it is unless the instruction or this style asks for another; a style that asks for one overrides any instruction to keep it.';

function asSentence(instruction: string): string {
  const text = instruction.trim();
  return /[.!?。！？؟।…:;]["'”’»)\]]*$/u.test(text) ? text : `${text}.`;
}

export function formatCustomStyleInstruction(instruction: string): string {
  return `Apply this style: ${asSentence(instruction)} Restyle only; do not add or remove information.`;
}

export function formatCustomStyleCleanupBlock(instruction: string): string {
  return `${formatCustomStyleInstruction(instruction)} ${CUSTOM_STYLE_PRIORITY_INSTRUCTION}`;
}

export function appendCustomStyleToTemplate(template: string, instruction: string): string {
  const trimmed = instruction.trim();
  if (!trimmed) return template;
  return `${template}\n\n${formatCustomStyleCleanupBlock(trimmed)}`;
}

export function composerCustomStyleSentence(instruction: string | undefined): string | null {
  const trimmed = instruction?.trim();
  if (!trimmed) return null;
  return `${formatCustomStyleInstruction(trimmed)} In this composition context, the style governs voice, formatting, and wording only — structural additions required by the instructions above (greetings, sign-offs, placeholders) still apply. ${KEEP_CUSTOM_STYLE_ADDRESS}`;
}

export function rewriteCustomStyleSentence(instruction: string | undefined): string | null {
  const trimmed = instruction?.trim();
  if (!trimmed) return null;
  return `${formatCustomStyleInstruction(trimmed)} Apply this style to the full rewritten text without shortening or omitting any content. ${KEEP_CUSTOM_STYLE_ADDRESS}`;
}

function normalizeRuleStyle(raw: unknown): StyleRuleStyle {
  if (!raw || typeof raw !== 'object') return { mode: 'default' };
  const candidate = raw as Record<string, unknown>;
  if (candidate.mode === 'raw') return { mode: 'raw' };
  if (
    candidate.mode === 'preset' &&
    typeof candidate.tone === 'string' &&
    PRESET_STYLE_TONES.includes(candidate.tone as PresetStyleTone)
  ) {
    return { mode: 'preset', tone: candidate.tone as PresetStyleTone };
  }
  if (candidate.mode === 'custom') {
    const instruction =
      typeof candidate.instruction === 'string'
        ? candidate.instruction.trim().slice(0, MAX_CUSTOM_STYLE_LENGTH)
        : '';
    return instruction ? { mode: 'custom', instruction } : { mode: 'default' };
  }
  return { mode: 'default' };
}

function normalizeRuleOverrides(raw: unknown): StyleRuleOverrides | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  const overrides: StyleRuleOverrides = {};
  if (typeof candidate.language === 'string' && candidate.language.trim()) {
    overrides.language = candidate.language.trim().slice(0, 32);
  }
  if (typeof candidate.translationTarget === 'string' && candidate.translationTarget.trim()) {
    overrides.translationTarget = candidate.translationTarget.trim().slice(0, 32);
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

export function normalizeStyleRule(raw: unknown): KeyboardStyleRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const id = typeof candidate.id === 'string' ? candidate.id.trim().slice(0, 80) : '';
  const name =
    typeof candidate.name === 'string'
      ? candidate.name.trim().slice(0, MAX_STYLE_RULE_NAME_LENGTH)
      : '';
  if (!id || !name) return null;
  const style = normalizeRuleStyle(candidate.style);
  const overrides = normalizeRuleOverrides(candidate.overrides);
  return {
    id,
    name,
    enabled: candidate.enabled !== false,
    style,
    ...(overrides ? { overrides } : {}),
  };
}

export function normalizeStyleRules(raw: unknown): KeyboardStyleRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: KeyboardStyleRule[] = [];
  for (const item of raw) {
    if (result.length >= MAX_STYLE_RULES) break;
    const rule = normalizeStyleRule(item);
    if (!rule || seen.has(rule.id)) continue;
    seen.add(rule.id);
    result.push(rule);
  }
  return result;
}

export function styleRuleHasEffect(
  style: StyleRuleStyle,
  overrides: StyleRuleOverrides | undefined,
): boolean {
  if (style.mode === 'raw' || style.mode === 'preset') return true;
  if (style.mode === 'custom') return style.instruction.trim().length > 0;
  return Boolean(overrides?.language || overrides?.translationTarget);
}

/**
 * Rules that only skip cleanup (`raw`) or change language/translation (`default`) always apply;
 * `preset` and `custom` style rewrites follow the same Cloud/BYOK cleanup availability as tones.
 */
export function isStyleRuleApplicable(
  rule: KeyboardStyleRule,
  mode: ProcessingMode,
  cleanupEnabled: boolean | undefined,
  options: { cleanupOnDevice?: boolean; translationApplicable?: boolean } = {},
): boolean {
  if (rule.style.mode === 'raw') return true;
  if (rule.style.mode === 'default') {
    const hasTranslationTarget = Boolean(
      rule.overrides?.translationTarget && rule.overrides.translationTarget !== 'off',
    );
    if (hasTranslationTarget && !rule.overrides?.language) {
      return options.translationApplicable ?? true;
    }
    return true;
  }
  if (options.cleanupOnDevice) return false;
  return isToneApplicable(mode, cleanupEnabled);
}

export function findActiveStyleRule(
  rules: readonly KeyboardStyleRule[] | undefined | null,
  activeId: string | null | undefined,
): KeyboardStyleRule | null {
  if (!activeId || !Array.isArray(rules)) return null;
  return rules.find((rule) => rule.id === activeId && rule.enabled) ?? null;
}

export function summarizeStyleRule(rule: KeyboardStyleRule): string {
  const parts: string[] = [];
  if (rule.style.mode === 'preset') {
    parts.push(toneLabel(rule.style.tone));
  } else if (rule.style.mode === 'custom') {
    parts.push('Custom style');
  } else if (rule.style.mode === 'raw') {
    parts.push('Raw · No cleanup');
  }
  if (rule.overrides?.language) {
    parts.push(
      rule.overrides.language === 'auto'
        ? 'Auto language'
        : translationLabel(rule.overrides.language),
    );
  }
  if (rule.overrides?.translationTarget === 'off') {
    parts.push('No translation');
  } else if (rule.overrides?.translationTarget) {
    parts.push(`→ ${translationLabel(rule.overrides.translationTarget)}`);
  }
  return parts.join(' · ') || 'Default style';
}

export function activeStyleLabel(
  config:
    | Pick<UserConfig, 'keyboardTone' | 'keyboardStyleRules' | 'activeKeyboardStyleRuleId'>
    | null
    | undefined,
): string {
  const activeRule = findActiveStyleRule(
    config?.keyboardStyleRules,
    config?.activeKeyboardStyleRuleId,
  );
  if (activeRule) return activeRule.name;
  return toneLabel(config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE);
}

export function toAppGroupStyleRuleItems(
  rules: readonly KeyboardStyleRule[] | undefined | null,
): KeyboardStyleRuleAppGroupItem[] {
  if (!Array.isArray(rules) || rules.length === 0) return [];
  return rules
    .filter((rule) => rule.enabled)
    .slice(0, MAX_STYLE_RULES)
    .map((rule) => {
      const target = rule.overrides?.translationTarget;
      const hasTranslationCode = Boolean(target && target !== 'off');
      return {
        id: rule.id,
        name: rule.name,
        subtitle: summarizeStyleRule(rule),
        mode: rule.style.mode,
        ...(rule.style.mode === 'preset' ? { tone: rule.style.tone } : {}),
        ...(rule.style.mode === 'custom' ? { customStyle: rule.style.instruction } : {}),
        ...(rule.overrides?.language ? { language: rule.overrides.language } : {}),
        ...(target ? { translationTarget: target } : {}),
        ...(hasTranslationCode && target ? { translationLabel: translationLabel(target) } : {}),
      };
    });
}

export function parseAppGroupStyleRuleItems(json: string | null | undefined): KeyboardStyleRule[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const rules: KeyboardStyleRule[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const style: StyleRuleStyle =
        item.mode === 'raw'
          ? { mode: 'raw' }
          : item.mode === 'preset' &&
              typeof item.tone === 'string' &&
              PRESET_STYLE_TONES.includes(item.tone as PresetStyleTone)
            ? { mode: 'preset', tone: item.tone as PresetStyleTone }
            : item.mode === 'custom' && typeof item.customStyle === 'string'
              ? { mode: 'custom', instruction: item.customStyle }
              : { mode: 'default' };
      const rule = normalizeStyleRule({
        id: item.id,
        name: item.name,
        enabled: true,
        style,
        overrides: {
          language: item.language,
          translationTarget: item.translationTarget,
        },
      });
      if (rule) rules.push(rule);
    }
    return rules;
  } catch {
    return [];
  }
}

export interface AppliedKeyboardStyle {
  /** Base ISO-639-1 code for STT APIs (no region subtag); undefined means auto-detect. */
  language: string | undefined;
  /** Explicit rule STT override for local engine routing: null = explicit auto, undefined = no override. */
  languageOverride: string | null | undefined;
  /** Full regional language code for cleanup & translation; null = explicit auto, undefined = no override. */
  cleanupLanguage: string | null | undefined;
  keyboardTone: KeyboardTone | undefined;
  customStyle: string | undefined;
  skipCleanup: boolean;
  fromStyleRule: boolean;
  translationTarget: string | undefined;
}

/**
 * Resolves effective dictation language, cleanup style/tone, and translation target when an
 * explicit keyboard style rule is active. Without a rule, every input passes through unchanged.
 */
export function applyStyleRuleToRequest(
  base: {
    language?: string;
    keyboardTone?: KeyboardTone;
    translationTarget?: string;
    localOnly?: boolean;
  },
  rule: KeyboardStyleRule | null | undefined,
): AppliedKeyboardStyle {
  if (!rule) {
    return {
      language: base.language,
      languageOverride: undefined,
      cleanupLanguage: undefined,
      keyboardTone: base.keyboardTone,
      customStyle: undefined,
      skipCleanup: false,
      fromStyleRule: false,
      translationTarget: base.translationTarget,
    };
  }

  const rawLanguageOverride = rule.overrides?.language;
  const sttOverride =
    rawLanguageOverride === 'auto'
      ? undefined
      : rawLanguageOverride
        ? toApiLanguage(rawLanguageOverride)
        : undefined;
  const language = rawLanguageOverride === 'auto' ? undefined : (sttOverride ?? base.language);
  const languageOverride = rawLanguageOverride === 'auto' ? null : (sttOverride ?? undefined);
  const cleanupLanguage =
    rawLanguageOverride === 'auto' ? null : (rawLanguageOverride ?? undefined);

  const targetOverride = rule.overrides?.translationTarget;
  const translationTarget = base.localOnly
    ? undefined
    : targetOverride === 'off'
      ? undefined
      : (targetOverride ?? base.translationTarget);

  if (rule.style.mode === 'raw') {
    return {
      language,
      languageOverride,
      cleanupLanguage,
      keyboardTone: 'default',
      customStyle: undefined,
      skipCleanup: true,
      fromStyleRule: true,
      translationTarget,
    };
  }
  if (rule.style.mode === 'preset') {
    return {
      language,
      languageOverride,
      cleanupLanguage,
      keyboardTone: rule.style.tone,
      customStyle: undefined,
      skipCleanup: false,
      fromStyleRule: true,
      translationTarget,
    };
  }
  if (rule.style.mode === 'custom' && rule.style.instruction.trim()) {
    return {
      language,
      languageOverride,
      cleanupLanguage,
      keyboardTone: 'default',
      customStyle: rule.style.instruction.trim(),
      skipCleanup: false,
      fromStyleRule: true,
      translationTarget,
    };
  }

  return {
    language,
    languageOverride,
    cleanupLanguage,
    keyboardTone: 'default',
    customStyle: undefined,
    skipCleanup: false,
    fromStyleRule: false,
    translationTarget,
  };
}

/**
 * Resolves the effective tone / customStyle to forward to cleanup for a keyboard
 * dictation or recovered orphan, ensuring on-device/local cleanup and inapplicable
 * processing modes never receive tones or custom style instructions.
 */
export function resolveCleanupStyleForKeyboard(
  options: {
    cleanupMode?: 'openwhispr' | 'providers' | 'local';
    activeMode: ProcessingMode;
    cleanupEnabled?: boolean;
  },
  applied: Pick<AppliedKeyboardStyle, 'keyboardTone' | 'customStyle' | 'fromStyleRule'>,
): {
  tone?: KeyboardTone;
  customStyle?: string;
  fromStyleRule?: boolean;
} {
  if (options.cleanupMode === 'local') return {};
  if (!isToneApplicable(options.activeMode, options.cleanupEnabled)) return {};
  if (applied.customStyle) {
    return { customStyle: applied.customStyle, fromStyleRule: true };
  }
  if (applied.keyboardTone && applied.keyboardTone !== 'default') {
    return {
      tone: applied.keyboardTone,
      ...(applied.fromStyleRule ? { fromStyleRule: true } : {}),
    };
  }
  return {};
}
