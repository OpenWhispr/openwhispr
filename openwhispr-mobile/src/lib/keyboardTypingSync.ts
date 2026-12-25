import { AppState, Platform } from 'react-native';
import type { KeyboardTypingLanguage, KeyboardTypingLayout, UserConfig } from '@/types';
import { useConfigStore } from '@/store/useConfigStore';
import { AppGroupStorage } from '../../modules/app-group-storage/src';

/**
 * What the keyboard reads from the App Group for typing (not dictation). Keep the keys and
 * values in step with the Swift keyboard in plugins/keyboard-extension/ios. A missing language
 * follows the device's preferred languages, a missing layout follows the language, haptics and
 * word suggestions default on, and left-handed mode defaults off. The keyboard also writes the
 * language and layout when the user switches them there, so those two are read back before they
 * are mirrored out.
 */
export const KEYBOARD_TYPING_KEYS = {
  LANGUAGE: 'keyboard_typing_language',
  LAYOUT: 'keyboard_typing_layout',
  HAPTICS_ENABLED: 'keyboard_haptics_enabled',
  SUGGESTIONS_ENABLED: 'keyboard_suggestions_enabled',
  LEFT_HANDED_MODE: 'keyboard_left_handed_mode',
  LEARNED_WORDS_CLEARED_AT_MS: 'keyboard_learned_words_cleared_at_ms',
} as const;

export const KEYBOARD_TYPING_LANGUAGES: { value: KeyboardTypingLanguage; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
  { value: 'es', label: 'Español' },
  { value: 'fr', label: 'Français' },
  { value: 'fr_CH', label: 'Français (Suisse)' },
  // Simplified Chinese, typed as pinyin.
  { value: 'zh', label: '简体拼音' },
  { value: 'other', label: 'Other (no typing help)' },
];

/**
 * Simplified Chinese pinyin requires a native build that bundles `lexicon-zh.bin` and the
 * pinyin engine (an OTA update can land on an older build that doesn't).
 */
export function keyboardChinesePinyinSupported(): boolean {
  return Platform.OS === 'ios' && AppGroupStorage.supportsKeyboardChinesePinyin;
}

/** The typing languages to offer in Settings, hiding Simplified Chinese on older native builds. */
export function offeredKeyboardTypingLanguages(
  language?: KeyboardTypingLanguage | null,
): typeof KEYBOARD_TYPING_LANGUAGES {
  if (keyboardChinesePinyinSupported() || language === 'zh') return KEYBOARD_TYPING_LANGUAGES;
  return KEYBOARD_TYPING_LANGUAGES.filter(({ value }) => value !== 'zh');
}

export const KEYBOARD_TYPING_LAYOUTS: { value: KeyboardTypingLayout; label: string }[] = [
  { value: 'qwerty', label: 'QWERTY' },
  { value: 'qwertz', label: 'QWERTZ' },
  // German with ä, ö and ü on held keys. Every other language types on it as on QWERTZ.
  { value: 'qwertz_no_umlauts', label: 'QWERTZ (no umlaut keys)' },
  { value: 'azerty', label: 'AZERTY' },
];

/** The layouts to offer: only German has umlaut keys to leave out, and Automatic may be German. */
export function offeredKeyboardTypingLayouts(
  language: KeyboardTypingLanguage | null,
  layout: KeyboardTypingLayout | null,
): typeof KEYBOARD_TYPING_LAYOUTS {
  return KEYBOARD_TYPING_LAYOUTS.filter(
    ({ value }) =>
      value !== 'qwertz_no_umlauts' || !language || language === 'de' || layout === value,
  );
}

// Anything else in a saved config reads as unset, so the keyboard's own default applies.
function knownValue<Value extends string>(
  options: { value: Value }[],
  value: string | null | undefined,
): Value | null {
  return options.find((option) => option.value === value)?.value ?? null;
}

export function keyboardTypingLanguage(config: UserConfig | null): KeyboardTypingLanguage | null {
  return knownValue(KEYBOARD_TYPING_LANGUAGES, config?.keyboardTypingLanguage);
}

export function keyboardTypingLayout(config: UserConfig | null): KeyboardTypingLayout | null {
  return knownValue(KEYBOARD_TYPING_LAYOUTS, config?.keyboardTypingLayout);
}

export function keyboardHapticsEnabled(config: UserConfig | null): boolean {
  return config?.keyboardHapticsEnabled ?? true;
}

export function keyboardSuggestionsEnabled(config: UserConfig | null): boolean {
  return config?.keyboardSuggestionsEnabled ?? true;
}

/**
 * Left-handed mode requires a native build whose keyboard extension reads
 * `keyboard_left_handed_mode` (an OTA update can land on an older build that doesn't).
 */
export function keyboardLeftHandedModeSupported(): boolean {
  return Platform.OS === 'ios' && AppGroupStorage.supportsKeyboardLeftHandedMode;
}

export function keyboardLeftHandedMode(config: UserConfig | null): boolean {
  return config?.keyboardLeftHandedMode ?? false;
}

let reconcilingCount = 0;
let pendingWriteCount = 0;

function writeOrRemove(key: string, value: string | null): void {
  if (value === null) AppGroupStorage.removeItem(key);
  else AppGroupStorage.setItem(key, value);
}

function writeKeyboardTypingKeys(): void {
  const config = useConfigStore.getState().config;
  writeOrRemove(KEYBOARD_TYPING_KEYS.LANGUAGE, keyboardTypingLanguage(config));
  writeOrRemove(KEYBOARD_TYPING_KEYS.LAYOUT, keyboardTypingLayout(config));
  AppGroupStorage.setItem(
    KEYBOARD_TYPING_KEYS.HAPTICS_ENABLED,
    keyboardHapticsEnabled(config) ? '1' : '0',
  );
  AppGroupStorage.setItem(
    KEYBOARD_TYPING_KEYS.SUGGESTIONS_ENABLED,
    keyboardSuggestionsEnabled(config) ? '1' : '0',
  );
  AppGroupStorage.setItem(
    KEYBOARD_TYPING_KEYS.LEFT_HANDED_MODE,
    keyboardLeftHandedMode(config) ? '1' : '0',
  );
}

// Saving config notifies subscribers (including an intermediate isLoading: true tick) before the
// new value lands, which would otherwise overwrite an optimistic write or a keyboard-made change.
function mirrorIfIdle(): void {
  if (reconcilingCount === 0 && pendingWriteCount === 0) {
    writeKeyboardTypingKeys();
  }
}

function persistTypingUpdate(updates: Partial<UserConfig>): void {
  pendingWriteCount += 1;
  useConfigStore
    .getState()
    .updateConfig(updates)
    .catch(() => {})
    .finally(() => {
      pendingWriteCount = Math.max(0, pendingWriteCount - 1);
      mirrorIfIdle();
    });
}

// The setters write the App Group key at once, so the keyboard has the choice without waiting
// on config persistence (as setKeyboardTone does).
export function setKeyboardTypingLanguage(language: KeyboardTypingLanguage | null): void {
  writeOrRemove(KEYBOARD_TYPING_KEYS.LANGUAGE, language);
  persistTypingUpdate({ keyboardTypingLanguage: language });
}

export function setKeyboardTypingLayout(layout: KeyboardTypingLayout | null): void {
  writeOrRemove(KEYBOARD_TYPING_KEYS.LAYOUT, layout);
  persistTypingUpdate({ keyboardTypingLayout: layout });
}

export function setKeyboardHapticsEnabled(enabled: boolean): void {
  AppGroupStorage.setItem(KEYBOARD_TYPING_KEYS.HAPTICS_ENABLED, enabled ? '1' : '0');
  persistTypingUpdate({ keyboardHapticsEnabled: enabled });
}

export function setKeyboardSuggestionsEnabled(enabled: boolean): void {
  AppGroupStorage.setItem(KEYBOARD_TYPING_KEYS.SUGGESTIONS_ENABLED, enabled ? '1' : '0');
  persistTypingUpdate({ keyboardSuggestionsEnabled: enabled });
}

export function setKeyboardLeftHandedMode(enabled: boolean): void {
  AppGroupStorage.setItem(KEYBOARD_TYPING_KEYS.LEFT_HANDED_MODE, enabled ? '1' : '0');
  persistTypingUpdate({ keyboardLeftHandedMode: enabled });
}

/** The keyboard forgets every word it learned the next time it opens. */
export function clearKeyboardLearnedWords(): void {
  AppGroupStorage.setItem(KEYBOARD_TYPING_KEYS.LEARNED_WORDS_CLEARED_AT_MS, String(Date.now()));
}

// Takes a language or layout the user switched in the keyboard into config, so the Keyboard screen
// shows it and the mirror doesn't undo it. A missing or invalid App Group value leaves config as the
// source of truth.
export async function reconcileKeyboardTypingFromAppGroup(): Promise<void> {
  reconcilingCount += 1;
  try {
    const config = useConfigStore.getState().config;
    const language = knownValue(
      KEYBOARD_TYPING_LANGUAGES,
      AppGroupStorage.getItem(KEYBOARD_TYPING_KEYS.LANGUAGE),
    );
    const layout = knownValue(
      KEYBOARD_TYPING_LAYOUTS,
      AppGroupStorage.getItem(KEYBOARD_TYPING_KEYS.LAYOUT),
    );
    const updates: Partial<UserConfig> = {};
    if (language && language !== keyboardTypingLanguage(config)) {
      updates.keyboardTypingLanguage = language;
    }
    if (layout && layout !== keyboardTypingLayout(config)) updates.keyboardTypingLayout = layout;
    if (Object.keys(updates).length > 0) await useConfigStore.getState().updateConfig(updates);
  } finally {
    reconcilingCount = Math.max(0, reconcilingCount - 1);
  }
}

async function guardedReconcile(): Promise<void> {
  reconcilingCount += 1;
  try {
    await reconcileKeyboardTypingFromAppGroup();
  } finally {
    reconcilingCount = Math.max(0, reconcilingCount - 1);
    mirrorIfIdle();
  }
}

/**
 * Keeps the typing preferences and the App Group in step: at start and whenever the app comes
 * to the foreground the keyboard's own language and layout are adopted first, then config is
 * mirrored out, as it is on every config change.
 */
export function startKeyboardTypingSync(): () => void {
  guardedReconcile().catch(() => {});

  const unsubConfig = useConfigStore.subscribe((state, prevState) => {
    if (state.config !== prevState.config) mirrorIfIdle();
  });
  const appStateSub = AppState.addEventListener('change', (state) => {
    if (state === 'active') guardedReconcile().catch(() => {});
  });

  return () => {
    unsubConfig();
    appStateSub.remove();
  };
}
