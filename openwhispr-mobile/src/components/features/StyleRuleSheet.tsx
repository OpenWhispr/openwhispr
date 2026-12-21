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
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { iosColor } from '@/config/colors';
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
import { toneLabel } from '@/lib/keyboardTone';
import { translationLabel } from '@/lib/keyboardTranslation';
import { keyboardCanTranslate } from '@/lib/keyboardTranslationSync';
import { safeHaptics } from '@/lib/utils';

const LABEL_COLOR = iosColor('label');
const PLACEHOLDER_COLOR = iosColor('tertiaryLabel');
const GLOBAL_DEFAULT = '__default__';

type StyleMode = StyleRuleStyle['mode'];

const STYLE_MODES: { id: StyleMode; label: string }[] = [
  { id: 'custom', label: 'Custom' },
  { id: 'preset', label: 'Tone' },
  { id: 'raw', label: 'Raw' },
  { id: 'default', label: 'Default' },
];

type Props = {
  visible: boolean;
  onClose: () => void;
  initial?: KeyboardStyleRule | null;
  existingNames: string[];
  onSubmit: (rule: KeyboardStyleRule) => void;
  onDelete?: (ruleId: string) => void;
};

const PickerRow = memo(function PickerRow({
  label,
  valueLabel,
  actions,
  onSelect,
}: {
  label: string;
  valueLabel: string;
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
        className="flex-row items-center justify-between py-2.5"
      >
        <Text className="text-[15px] text-label">{label}</Text>
        <View className="max-w-[200px] flex-row items-center gap-1.5">
          <Text numberOfLines={1} className="shrink text-[15px] text-secondaryLabel">
            {valueLabel}
          </Text>
          <SystemIcon
            name="chevron.up.chevron.down"
            mdName="ChevronsUpDown"
            size={13}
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
  const [name, setName] = useState('');
  const [mode, setMode] = useState<StyleMode>('custom');
  const [presetTone, setPresetTone] = useState<PresetStyleTone>('formal');
  const [instruction, setInstruction] = useState('');
  const [language, setLanguage] = useState('');
  const [translationTarget, setTranslationTarget] = useState('');
  const [enabled, setEnabled] = useState(true);
  const nameRef = useRef<TextInputInstance>(null);
  const instructionRef = useRef<TextInputInstance>(null);
  const isEditing = Boolean(initial);
  const canTranslate = keyboardCanTranslate();

  useEffect(() => {
    if (!visible) return;
    if (initial) {
      setName(initial.name);
      setMode(initial.style.mode);
      setPresetTone(initial.style.mode === 'preset' ? initial.style.tone : 'formal');
      setInstruction(initial.style.mode === 'custom' ? initial.style.instruction : '');
      setLanguage(initial.overrides?.language ?? '');
      setTranslationTarget(initial.overrides?.translationTarget ?? '');
      setEnabled(initial.enabled);
    } else {
      setName('');
      setMode('custom');
      setPresetTone('formal');
      setInstruction('');
      setLanguage('');
      setTranslationTarget('');
      setEnabled(true);
      const timer = setTimeout(() => nameRef.current?.focus(), 120);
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
  const canSubmit = trimmedName.length > 0 && !isDuplicate && hasEffect;

  const validationError = isDuplicate
    ? 'A style rule with that name already exists.'
    : mode === 'custom' && trimmedName.length > 0 && trimmedInstruction.length === 0
      ? 'Add writing instructions or choose another style mode.'
      : mode === 'default' && trimmedName.length > 0 && !draftOverrides
        ? 'Pick a language or translation override, or choose another style mode.'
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
      <Text className="mb-2 ml-1 text-[12px] font-semibold uppercase tracking-wider text-secondaryLabel">
        Name
      </Text>
      <View style={styles.continuous} className="rounded-xl bg-tertiarySystemFill px-3.5 py-3">
        <TextInput
          ref={nameRef}
          accessibilityLabel="Rule name"
          value={name}
          onChangeText={setName}
          placeholder="e.g. Slack Concise, Client Email (ES)"
          placeholderTextColor={PLACEHOLDER_COLOR}
          maxLength={MAX_STYLE_RULE_NAME_LENGTH}
          returnKeyType={mode === 'custom' ? 'next' : 'done'}
          onSubmitEditing={handleNameSubmit}
          style={styles.input}
        />
      </View>

      <Text className="mb-2 ml-1 mt-5 text-[12px] font-semibold uppercase tracking-wider text-secondaryLabel">
        Writing style
      </Text>
      <View className="flex-row gap-2">
        {STYLE_MODES.map((option) => {
          const active = mode === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => {
                safeHaptics('selection');
                setMode(option.id);
              }}
              style={styles.continuous}
              className={`flex-1 items-center rounded-xl border py-2.5 ${
                active
                  ? 'border-link bg-link/15'
                  : 'border-separator bg-secondarySystemGroupedBackground'
              }`}
            >
              <Text className={`text-[13px] font-semibold ${active ? 'text-link' : 'text-label'}`}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {mode === 'custom' ? (
        <View className="mt-3">
          <View style={styles.continuous} className="rounded-xl bg-tertiarySystemFill px-3.5 py-3">
            <TextInput
              ref={instructionRef}
              accessibilityLabel="Custom style instructions"
              value={instruction}
              onChangeText={setInstruction}
              placeholder="Describe how OpenWhispr should write your dictation…"
              placeholderTextColor={PLACEHOLDER_COLOR}
              maxLength={MAX_CUSTOM_STYLE_LENGTH}
              multiline
              style={[styles.input, styles.multiline]}
            />
          </View>
          <View className="mt-2 flex-row items-start justify-between gap-2">
            <View className="flex-1 flex-row flex-wrap gap-1.5">
              {STYLE_RULE_EXAMPLES.map((example) => (
                <Pressable
                  key={example.label}
                  accessibilityRole="button"
                  accessibilityHint={`Replaces instructions with ${example.label.toLowerCase()} style`}
                  onPress={() => {
                    safeHaptics('selection');
                    setInstruction(example.instruction);
                  }}
                  style={styles.continuous}
                  className="rounded-full bg-secondarySystemGroupedBackground px-2.5 py-1"
                >
                  <Text className="text-[12px] font-medium text-secondaryLabel">
                    {example.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Text className="pt-1 text-[12px] text-tertiaryLabel">
              {instruction.length}/{MAX_CUSTOM_STYLE_LENGTH}
            </Text>
          </View>
        </View>
      ) : null}

      {mode === 'preset' ? (
        <View className="mt-3 flex-row flex-wrap gap-2">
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
                className={`rounded-xl border px-3.5 py-2 ${
                  selected
                    ? 'border-link bg-link/15'
                    : 'border-separator bg-secondarySystemGroupedBackground'
                }`}
              >
                <Text
                  className={`text-[14px] font-medium ${selected ? 'text-link' : 'text-label'}`}
                >
                  {toneLabel(tone)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {mode === 'raw' ? (
        <Text className="mt-2.5 px-1 text-[13px] text-secondaryLabel">
          Inserts the raw transcript with no AI cleanup. Snippets and translation still apply if
          enabled.
        </Text>
      ) : null}

      {mode === 'default' ? (
        <Text className="mt-2.5 px-1 text-[13px] text-secondaryLabel">
          Uses standard cleanup with the language or translation overrides below.
        </Text>
      ) : null}

      <Text className="mb-2 ml-1 mt-5 text-[12px] font-semibold uppercase tracking-wider text-secondaryLabel">
        Overrides
      </Text>
      <View
        style={styles.continuous}
        className="rounded-xl bg-secondarySystemGroupedBackground px-3.5"
      >
        <PickerRow
          label="Dictation language"
          valueLabel={languageLabel}
          actions={languageActions}
          onSelect={handleSelectLanguage}
        />
        {canTranslate ? (
          <>
            <View className="h-px bg-separator" />
            <PickerRow
              label="Translate to"
              valueLabel={translationDisplayLabel}
              actions={translationActions}
              onSelect={handleSelectTranslation}
            />
          </>
        ) : null}
      </View>

      {isEditing ? (
        <View
          style={styles.continuous}
          className="mt-4 flex-row items-center justify-between rounded-xl bg-secondarySystemGroupedBackground px-3.5 py-2.5"
        >
          <View className="flex-1 pr-3">
            <Text className="text-[15px] text-label">Show in keyboard menu</Text>
            <Text className="text-[12px] text-secondaryLabel">
              Disabled rules stay saved here without cluttering the keyboard.
            </Text>
          </View>
          <SettingsSwitch
            accessibilityLabel="Show in keyboard menu"
            value={enabled}
            onValueChange={setEnabled}
          />
        </View>
      ) : null}

      {validationError ? (
        <Text className="mt-3 px-1 text-[12px] text-systemRed">{validationError}</Text>
      ) : null}

      <View className="h-4" />
    </FormSheet>
  );
}

const styles = StyleSheet.create({
  continuous: {
    borderCurve: 'continuous',
  },
  input: {
    color: LABEL_COLOR,
    fontFamily: AppFont.regular,
    fontSize: 15,
    fontWeight: '400',
  },
  multiline: {
    minHeight: 82,
    textAlignVertical: 'top',
  },
});
