import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type TextInputInstance,
} from 'react-native';
import { MenuView, type MenuAction } from '@react-native-menu/menu';
import { Text } from '@/components/ui/Text';
import { FormSheet } from '@/components/ui/FormSheet';
import { SegmentedControl, type SegmentedControlOption } from '@/components/ui/SegmentedControl';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';
import registry from '@/config/languageRegistry.json';
import { confirmDestructive } from '@/lib/alerts';
import { AppFont } from '@/lib/fonts';
import {
  MAX_CUSTOM_STYLE_LENGTH,
  MAX_STYLE_RULE_NAME_LENGTH,
  PRESET_STYLE_TONES,
  STYLE_RULE_EXAMPLES,
  styleRuleHasEffect,
  type KeyboardStyleRule,
  type PresetStyleTone,
  type StyleRuleOverrides,
  type StyleRuleStyle,
} from '@/lib/keyboardStyleRules';
import { KEYBOARD_TONES, toneLabel } from '@/lib/keyboardTone';
import { translationLabel } from '@/lib/keyboardTranslation';
import { keyboardCanTranslate } from '@/lib/keyboardTranslationSync';
import { safeHaptics } from '@/lib/utils';

const GLOBAL_DEFAULT = '__default__';

type StyleMode = StyleRuleStyle['mode'];

const STYLE_MODE_OPTIONS: readonly SegmentedControlOption<StyleMode>[] = [
  { value: 'custom', label: 'Custom', testID: 'style-mode-custom' },
  { value: 'preset', label: 'Tone', testID: 'style-mode-preset' },
  { value: 'raw', label: 'Raw', testID: 'style-mode-raw' },
  { value: 'default', label: 'Default', testID: 'style-mode-default' },
];

const TONE_DESCRIPTION_BY_VALUE = new Map(KEYBOARD_TONES.map((t) => [t.value, t.description]));

type Props = {
  visible: boolean;
  onClose: () => void;
  initial?: KeyboardStyleRule | null;
  existingNames: string[];
  onSubmit: (rule: KeyboardStyleRule) => void;
  onDelete?: (ruleId: string) => void;
};

const PickerRow = memo(function PickerRow({
  icon,
  mdIcon,
  label,
  valueLabel,
  hasOverride,
  actions,
  onSelect,
}: {
  icon: string;
  mdIcon: LucideIconName;
  label: string;
  valueLabel: string;
  hasOverride: boolean;
  actions: MenuAction[];
  onSelect: (id: string) => void;
}): React.ReactElement {
  return (
    <MenuView
      title={label}
      shouldOpenOnLongPress={false}
      actions={actions}
      onOpenMenu={() => Keyboard.dismiss()}
      onPressAction={({ nativeEvent }) => {
        safeHaptics('selection');
        onSelect(nativeEvent.event);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${valueLabel}`}
        className="flex-row items-center justify-between gap-3 px-4 py-3.5 active:bg-tertiarySystemFill"
      >
        <View className="shrink-0 flex-row items-center gap-3">
          <View className="h-5 w-5 items-center justify-center">
            <SystemIcon name={icon} mdName={mdIcon} size={18} color="secondaryLabel" />
          </View>
          <Text numberOfLines={1} className="text-[15px] font-medium text-label">
            {label}
          </Text>
        </View>
        <View className="min-w-0 flex-1 flex-row items-center justify-end gap-1.5">
          <Text
            numberOfLines={1}
            className={`shrink text-[15px] ${
              hasOverride ? 'font-medium text-brand-text' : 'text-secondaryLabel'
            }`}
          >
            {valueLabel}
          </Text>
          <SystemIcon
            name="chevron.up.chevron.down"
            mdName="ChevronsUpDown"
            size={12}
            color="tertiaryLabel"
          />
        </View>
      </Pressable>
    </MenuView>
  );
});

export function StyleRuleSheet({
  visible,
  onClose,
  initial,
  existingNames,
  onSubmit,
  onDelete,
}: Props) {
  const { palette, isDark } = useThemePalette();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<StyleMode>('custom');
  const [presetTone, setPresetTone] = useState<PresetStyleTone>('formal');
  const [instruction, setInstruction] = useState('');
  const [language, setLanguage] = useState('');
  const [translationTarget, setTranslationTarget] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [overridesExpanded, setOverridesExpanded] = useState(false);
  const [focusedField, setFocusedField] = useState<'name' | 'instruction' | null>(null);
  const nameRef = useRef<TextInputInstance>(null);
  const instructionRef = useRef<TextInputInstance>(null);
  const isEditing = Boolean(initial);
  const canTranslate = keyboardCanTranslate();

  useEffect(() => {
    if (!visible) {
      setFocusedField(null);
      return;
    }
    if (initial) {
      setName(initial.name);
      setMode(initial.style.mode);
      setPresetTone(initial.style.mode === 'preset' ? initial.style.tone : 'formal');
      setInstruction(initial.style.mode === 'custom' ? initial.style.instruction : '');
      setLanguage(initial.overrides?.language ?? '');
      setTranslationTarget(initial.overrides?.translationTarget ?? '');
      setEnabled(initial.enabled);
      setOverridesExpanded(
        Boolean(
          initial.overrides?.language ||
            initial.overrides?.translationTarget ||
            initial.style.mode === 'default',
        ),
      );
    } else {
      setName('');
      setMode('custom');
      setPresetTone('formal');
      setInstruction('');
      setLanguage('');
      setTranslationTarget('');
      setEnabled(true);
      setOverridesExpanded(false);
      const timer = setTimeout(() => nameRef.current?.focus(), 140);
      return () => clearTimeout(timer);
    }
  }, [visible, initial]);

  const trimmedName = name.trim();
  const trimmedInstruction = instruction.trim();
  const isDuplicate = existingNames.includes(trimmedName.toLowerCase());

  const draftStyle: StyleRuleStyle = useMemo(() => {
    if (mode === 'preset') return { mode: 'preset', tone: presetTone };
    if (mode === 'custom') return { mode: 'custom', instruction: trimmedInstruction };
    return { mode };
  }, [mode, presetTone, trimmedInstruction]);

  const draftOverrides: StyleRuleOverrides | undefined = useMemo(() => {
    const next: StyleRuleOverrides = {};
    if (language) next.language = language;
    if (translationTarget) next.translationTarget = translationTarget;
    return Object.keys(next).length > 0 ? next : undefined;
  }, [language, translationTarget]);

  const hasEffect = styleRuleHasEffect(draftStyle, draftOverrides);
  // Counts the trimmed text Save keeps. normalizeStyleRule would silently cut anything longer.
  const instructionTooLong =
    mode === 'custom' && trimmedInstruction.length > MAX_CUSTOM_STYLE_LENGTH;
  const canSubmit = trimmedName.length > 0 && !isDuplicate && hasEffect && !instructionTooLong;

  const duplicateNameError = isDuplicate ? 'A style rule with that name already exists.' : null;
  const missingEffectHint =
    !isDuplicate && trimmedName.length > 0 && !hasEffect
      ? mode === 'custom'
        ? 'Add writing instructions or pick a quick starter to save.'
        : canTranslate
          ? 'Pick a language or translation override above, or choose another style mode.'
          : 'Pick a dictation language override above, or choose another style mode.'
      : null;

  const languageActions = useMemo<MenuAction[]>(
    () => [
      {
        id: GLOBAL_DEFAULT,
        title: 'Global default',
        state: language ? 'off' : 'on',
      },
      ...registry.languages.map(({ code, label }) => ({
        id: code,
        title: label,
        state: (language === code ? 'on' : 'off') as MenuAction['state'],
      })),
    ],
    [language],
  );

  const translationActions = useMemo<MenuAction[]>(
    () => [
      {
        id: GLOBAL_DEFAULT,
        title: 'Global default',
        state: translationTarget ? 'off' : 'on',
      },
      {
        id: 'off',
        title: 'Force off',
        state: translationTarget === 'off' ? 'on' : 'off',
      },
      ...registry.languages
        .filter(({ code }) => code !== 'auto')
        .map(({ code, label }) => ({
          id: code,
          title: label,
          state: (translationTarget === code ? 'on' : 'off') as MenuAction['state'],
        })),
    ],
    [translationTarget],
  );

  const handleSelectMode = useCallback((nextMode: StyleMode) => {
    safeHaptics('selection');
    if (nextMode !== 'custom') {
      Keyboard.dismiss();
    }
    if (nextMode === 'default') {
      setOverridesExpanded(true);
    }
    setMode(nextMode);
  }, []);

  const handleSelectLanguage = useCallback((value: string) => {
    setLanguage(value === GLOBAL_DEFAULT ? '' : value);
  }, []);

  const handleSelectTranslation = useCallback((value: string) => {
    setTranslationTarget(value === GLOBAL_DEFAULT ? '' : value);
  }, []);

  const handleNameSubmit = useCallback(() => {
    if (mode === 'custom') {
      instructionRef.current?.focus();
    } else {
      Keyboard.dismiss();
    }
  }, [mode]);

  const languageLabel = !language ? 'Global default' : translationLabel(language);
  const translationDisplayLabel = !translationTarget
    ? 'Global default'
    : translationTarget === 'off'
      ? 'Force off'
      : translationLabel(translationTarget);

  const overridesSummary = useMemo(() => {
    const parts: string[] = [];
    if (language) parts.push(translationLabel(language));
    if (translationTarget === 'off') {
      parts.push('Translate: Off');
    } else if (translationTarget) {
      parts.push(`→ ${translationLabel(translationTarget)}`);
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [language, translationTarget]);

  const overridesTitle = canTranslate ? 'Language & translation' : 'Dictation language';

  const handleToggleOverrides = useCallback(() => {
    safeHaptics('selection');
    setOverridesExpanded((prev) => {
      if (!prev) Keyboard.dismiss();
      return !prev;
    });
  }, []);

  const handleSubmit = () => {
    if (!canSubmit) return;
    safeHaptics('light');
    onSubmit({
      id: initial?.id ?? `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: trimmedName.slice(0, MAX_STYLE_RULE_NAME_LENGTH),
      enabled,
      style: draftStyle,
      ...(draftOverrides ? { overrides: draftOverrides } : {}),
    });
    onClose();
  };

  const destructiveAction =
    isEditing && initial && onDelete
      ? {
          label: 'Delete Rule',
          onPress: () =>
            confirmDestructive('Delete style rule?', `"${initial.name}" will be deleted.`, () => {
              safeHaptics('warning');
              onDelete(initial.id);
              onClose();
            }),
        }
      : undefined;

  const cardSurfaceStyle = useMemo(
    () => [
      { borderRadius: CARD_RADIUS, borderCurve: 'continuous' as const },
      !isDark && CARD_SHADOW,
    ],
    [isDark],
  );

  const nameBorderColor = isDuplicate
    ? palette.redSolid
    : focusedField === 'name'
      ? palette.borderFocus
      : palette.borderDefault;

  const instructionBorderColor =
    focusedField === 'instruction' ? palette.borderFocus : palette.borderDefault;

  return (
    <FormSheet
      visible={visible}
      onClose={onClose}
      title={isEditing ? 'Edit style rule' : 'New style rule'}
      subtitle="Switch between your saved rules right from the keyboard menu."
      submitLabel={isEditing ? 'Save' : 'Save rule'}
      canSubmit={canSubmit}
      onSubmit={handleSubmit}
      destructiveAction={destructiveAction}
    >
      <View className="pb-6">
        <Text className="mb-2 ml-1 text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel">
          Name
        </Text>
        <View
          style={[styles.inputShell, { borderColor: nameBorderColor }]}
          className="flex-row items-center rounded-[12px] border bg-surface-primary px-3.5"
        >
          <TextInput
            ref={nameRef}
            accessibilityLabel="Rule name"
            value={name}
            onChangeText={setName}
            onFocus={() => setFocusedField('name')}
            onBlur={() => setFocusedField((curr) => (curr === 'name' ? null : curr))}
            placeholder="e.g. Slack Concise, Client Email (ES)"
            placeholderTextColor={palette.textTertiary}
            selectionColor={palette.brandSolid}
            maxLength={MAX_STYLE_RULE_NAME_LENGTH}
            returnKeyType={mode === 'custom' ? 'next' : 'done'}
            onSubmitEditing={handleNameSubmit}
            style={[styles.input, styles.singleLineInput, { color: palette.textPrimary }]}
          />
          {name.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear rule name"
              onPress={() => {
                setName('');
                nameRef.current?.focus();
              }}
              hitSlop={8}
              className="ml-2 active:opacity-60"
            >
              <SystemIcon
                name="xmark.circle.fill"
                mdName="XCircle"
                size={16}
                color="tertiaryLabel"
              />
            </Pressable>
          ) : null}
        </View>
        {duplicateNameError ? (
          <View
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="mt-1.5 flex-row items-center gap-1.5 px-1"
          >
            <SystemIcon
              name="exclamationmark.circle"
              mdName="AlertCircle"
              size={13}
              color="redSolid"
            />
            <Text className="flex-1 text-[12.5px] text-red-text">{duplicateNameError}</Text>
          </View>
        ) : null}

        <Text className="mb-2 ml-1 mt-5 text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel">
          Writing style
        </Text>
        <SegmentedControl
          options={STYLE_MODE_OPTIONS}
          value={mode}
          onChange={handleSelectMode}
          size="sm"
        />

        {mode === 'custom' ? (
          <View className="mt-4">
            <View className="mb-2 flex-row items-center justify-between px-1">
              <Text className="text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel">
                Instructions
              </Text>
              <Text
                className={`text-[11px] font-medium ${
                  instructionTooLong ? 'text-red-text' : 'text-tertiaryLabel'
                }`}
              >
                {trimmedInstruction.length}/{MAX_CUSTOM_STYLE_LENGTH}
              </Text>
            </View>
            <View
              style={[styles.inputShell, { borderColor: instructionBorderColor }]}
              className="rounded-[12px] border bg-surface-primary px-3.5 py-3"
            >
              <TextInput
                ref={instructionRef}
                accessibilityLabel="Custom style instructions"
                value={instruction}
                onChangeText={setInstruction}
                onFocus={() => setFocusedField('instruction')}
                onBlur={() => setFocusedField((curr) => (curr === 'instruction' ? null : curr))}
                placeholder="Describe how OpenWhispr should write your dictation…"
                placeholderTextColor={palette.textTertiary}
                selectionColor={palette.brandSolid}
                multiline
                style={[styles.input, styles.multiline, { color: palette.textPrimary }]}
              />
            </View>

            <Text className="mb-2 ml-1 mt-3 text-[11px] font-medium text-tertiaryLabel">
              Quick starters
            </Text>
            <View className="flex-row flex-wrap gap-2">
              {STYLE_RULE_EXAMPLES.map((example) => {
                const active = trimmedInstruction === example.instruction;
                return (
                  <Pressable
                    key={example.label}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityHint={`Replaces instructions with ${example.label.toLowerCase()} style`}
                    onPress={() => {
                      safeHaptics('selection');
                      setInstruction(example.instruction);
                    }}
                    style={styles.continuous}
                    className={`rounded-full border px-3 py-1.5 active:opacity-75 ${
                      active
                        ? 'border-brand-border bg-brand-surface'
                        : 'border-border-default bg-surface-primary'
                    }`}
                  >
                    <Text
                      className={`text-[12.5px] font-medium ${
                        active ? 'text-brand-text' : 'text-secondaryLabel'
                      }`}
                    >
                      {example.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {mode === 'preset' ? (
          <View className="mt-3.5">
            <View className="flex-row flex-wrap gap-2">
              {PRESET_STYLE_TONES.map((tone) => {
                const selected = presetTone === tone;
                return (
                  <Pressable
                    key={tone}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      safeHaptics('selection');
                      setPresetTone(tone);
                    }}
                    style={styles.continuous}
                    className={`rounded-full border px-3.5 py-2 active:opacity-75 ${
                      selected
                        ? 'border-brand-border bg-brand-surface'
                        : 'border-border-default bg-surface-primary'
                    }`}
                  >
                    <Text
                      className={`text-[13.5px] font-semibold ${
                        selected ? 'text-brand-text' : 'text-label'
                      }`}
                    >
                      {toneLabel(tone)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text className="ml-1 mt-2.5 text-[12.5px] leading-[18px] text-secondaryLabel">
              {TONE_DESCRIPTION_BY_VALUE.get(presetTone) ?? ''}
            </Text>
          </View>
        ) : null}

        {mode === 'raw' ? (
          <View
            style={styles.continuous}
            className="mt-3.5 flex-row items-start gap-2.5 rounded-[12px] border border-border-default bg-surface-primary px-3.5 py-3"
          >
            <View className="mt-0.5">
              <SystemIcon name="info.circle" mdName="Info" size={15} color="secondaryLabel" />
            </View>
            <Text className="flex-1 text-[13px] leading-[18px] text-secondaryLabel">
              Inserts the raw transcript with no AI cleanup. Snippets and translation still apply if
              enabled.
            </Text>
          </View>
        ) : null}

        {mode === 'default' ? (
          <View
            style={styles.continuous}
            className="mt-3.5 flex-row items-start gap-2.5 rounded-[12px] border border-border-default bg-surface-primary px-3.5 py-3"
          >
            <View className="mt-0.5">
              <SystemIcon name="info.circle" mdName="Info" size={15} color="secondaryLabel" />
            </View>
            <Text className="flex-1 text-[13px] leading-[18px] text-secondaryLabel">
              {canTranslate
                ? 'Uses standard cleanup with the language or translation overrides below.'
                : 'Uses standard cleanup with the dictation language override below.'}
            </Text>
          </View>
        ) : null}

        <View style={cardSurfaceStyle} className="mt-5 bg-surface-primary">
          <View
            style={styles.continuous}
            className="overflow-hidden rounded-[16px] border border-border-default"
          >
            <Pressable
              testID="style-rule-overrides-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded: overridesExpanded }}
              accessibilityLabel={`${overridesTitle}, ${overridesSummary ?? 'optional'}`}
              onPress={handleToggleOverrides}
              className="flex-row items-center justify-between gap-3 px-4 py-3.5 active:bg-tertiarySystemFill"
            >
              <View className="shrink-0 flex-row items-center gap-3">
                <View className="h-5 w-5 items-center justify-center">
                  <SystemIcon
                    name="globe"
                    mdName="Globe"
                    size={18}
                    color={overridesSummary ? 'brandSolid' : 'secondaryLabel'}
                  />
                </View>
                <Text numberOfLines={1} className="text-[15px] font-medium text-label">
                  {overridesTitle}
                </Text>
              </View>
              <View className="min-w-0 flex-1 flex-row items-center justify-end gap-1.5">
                <Text
                  numberOfLines={1}
                  className={`shrink text-[14px] ${
                    overridesSummary ? 'font-medium text-brand-text' : 'text-tertiaryLabel'
                  }`}
                >
                  {overridesSummary ?? 'Optional'}
                </Text>
                <SystemIcon
                  name={overridesExpanded ? 'chevron.up' : 'chevron.down'}
                  mdName={overridesExpanded ? 'ChevronUp' : 'ChevronDown'}
                  size={12}
                  color="tertiaryLabel"
                />
              </View>
            </Pressable>

            {overridesExpanded ? (
              <>
                <View className="bg-border-default" style={{ height: StyleSheet.hairlineWidth }} />
                <PickerRow
                  icon="globe"
                  mdIcon="Globe"
                  label="Dictation language"
                  valueLabel={languageLabel}
                  hasOverride={Boolean(language)}
                  actions={languageActions}
                  onSelect={handleSelectLanguage}
                />
                {canTranslate ? (
                  <>
                    <View
                      className="ml-12 bg-border-default"
                      style={{ height: StyleSheet.hairlineWidth }}
                    />
                    <PickerRow
                      icon="character.bubble"
                      mdIcon="Languages"
                      label="Translate to"
                      valueLabel={translationDisplayLabel}
                      hasOverride={Boolean(translationTarget)}
                      actions={translationActions}
                      onSelect={handleSelectTranslation}
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </View>
        </View>

        {isEditing ? (
          <View style={cardSurfaceStyle} className="mt-4 bg-surface-primary">
            <View
              style={styles.continuous}
              className="flex-row items-center justify-between rounded-[16px] border border-border-default px-4 py-3"
            >
              <View className="flex-1 pr-3">
                <Text className="text-[15px] font-medium text-label">Show in keyboard menu</Text>
                <Text className="mt-0.5 text-[12.5px] leading-[17px] text-secondaryLabel">
                  Disabled rules stay saved here without cluttering the keyboard.
                </Text>
              </View>
              <SettingsSwitch
                accessibilityLabel="Show in keyboard menu"
                value={enabled}
                onValueChange={setEnabled}
              />
            </View>
          </View>
        ) : null}

        {instructionTooLong ? (
          <Text className="mt-3 px-1 text-[12.5px] leading-[18px] text-secondaryLabel">
            Shorten the instructions to {MAX_CUSTOM_STYLE_LENGTH} characters to save.
          </Text>
        ) : null}
        {missingEffectHint ? (
          <Text className="mt-3 px-1 text-[12.5px] leading-[18px] text-secondaryLabel">
            {missingEffectHint}
          </Text>
        ) : null}
      </View>
    </FormSheet>
  );
}

const styles = StyleSheet.create({
  continuous: {
    borderCurve: 'continuous',
  },
  inputShell: {
    borderCurve: 'continuous',
  },
  input: {
    fontFamily: AppFont.regular,
    fontSize: 15,
    fontWeight: '400',
  },
  singleLineInput: {
    flex: 1,
    minHeight: 46,
    paddingVertical: 11,
  },
  multiline: {
    minHeight: 96,
    lineHeight: 21,
    textAlignVertical: 'top',
  },
});
