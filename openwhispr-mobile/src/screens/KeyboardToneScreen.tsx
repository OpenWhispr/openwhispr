import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { StyleRuleSheet } from '@/components/features/StyleRuleSheet';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import {
  MAX_STYLE_RULES,
  findActiveStyleRule,
  isStyleRuleApplicable,
  normalizeStyleRules,
  summarizeStyleRule,
  type KeyboardStyleRule,
} from '@/lib/keyboardStyleRules';
import {
  reconcileKeyboardToneFromAppGroup,
  saveKeyboardStyleRules,
  setActiveKeyboardStyleRule,
  setKeyboardTone,
} from '@/lib/keyboardToneSync';
import { resolveCustomPrompt } from '@/config/prompts/registry';
import { safeHaptics } from '@/lib/utils';
import type { KeyboardTone } from '@/types';

// One sentence as dictated, and how each tone's cleanup writes it. Shown on My Style's Style
// screen so a tone can be judged before it's picked.
const PREVIEW_SPOKEN = "hey can we move the design sync to thursday i'll send the agenda tonight";
const PREVIEW_WRITTEN: Record<KeyboardTone, string> = {
  default: "Hey, can we move the design sync to Thursday? I'll send the agenda tonight.",
  formal:
    'Hello, would it be possible to move the design sync to Thursday? I will send the agenda this evening.',
  casual: "Hey, can we push the design sync to Thursday? I'll send the agenda tonight.",
  very_casual: "hey can we push design sync to thursday? i'll send the agenda tonight",
  excited: "Hey! Can we move the design sync to Thursday? I'll send the agenda tonight!",
};

function StylePreview({
  tone,
  activeRule,
}: {
  tone: KeyboardTone;
  activeRule: KeyboardStyleRule | null;
}) {
  const writtenLabel = activeRule ? activeRule.name : 'OpenWhispr writes';
  const writtenText = activeRule
    ? activeRule.style.mode === 'raw'
      ? PREVIEW_SPOKEN
      : activeRule.style.mode === 'preset'
        ? PREVIEW_WRITTEN[activeRule.style.tone]
        : activeRule.style.mode === 'custom'
          ? `Follows your rule: “${activeRule.style.instruction}”`
          : PREVIEW_WRITTEN.default
    : PREVIEW_WRITTEN[tone];
  const overrideSummary = activeRule?.overrides ? summarizeStyleRule(activeRule) : null;

  return (
    <View className="mx-4 mb-4" style={styles.continuous}>
      <View
        style={styles.continuous}
        className="gap-3 rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-4 py-3.5"
      >
        <View className="gap-1">
          <Text className="text-[12px] font-semibold uppercase tracking-wider text-tertiaryLabel">
            You say
          </Text>
          <Text className="text-[15px] leading-5 text-secondaryLabel">{PREVIEW_SPOKEN}</Text>
        </View>
        <View className="h-px bg-separator" />
        <View className="gap-1">
          <Text className="text-[12px] font-semibold uppercase tracking-wider text-link">
            {writtenLabel}
          </Text>
          <Text
            testID="tone-preview-written"
            numberOfLines={activeRule?.style.mode === 'custom' ? 3 : undefined}
            className="text-[15px] leading-5 text-label"
          >
            {writtenText}
          </Text>
          {overrideSummary ? (
            <Text
              testID="tone-preview-overrides"
              className="mt-0.5 text-[12px] text-secondaryLabel"
            >
              {overrideSummary}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

/** The style & custom rules screen: Account → Keyboard → Tone & Style, and My Style → Style. */
export function KeyboardToneSettings({ showPreview = false }: { showPreview?: boolean }) {
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [editingRule, setEditingRule] = useState<KeyboardStyleRule | null>(null);

  useFocusEffect(
    useCallback(() => {
      reconcileKeyboardToneFromAppGroup().catch(() => {});
    }, []),
  );

  const selectedTone: KeyboardTone = config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
  const rules = useMemo(
    () => normalizeStyleRules(config?.keyboardStyleRules),
    [config?.keyboardStyleRules],
  );
  const activeRule = useMemo(
    () => findActiveStyleRule(rules, config?.activeKeyboardStyleRuleId),
    [rules, config?.activeKeyboardStyleRuleId],
  );
  const cleanupOnDevice = config?.inference?.cleanup?.mode === 'local';
  const applicable = !cleanupOnDevice && isToneApplicable(activeMode, config?.cleanupEnabled);
  const hasCustomPrompt = useCustomPromptsStore(
    (state) => resolveCustomPrompt(state.customPrompts.cleanup) !== undefined,
  );
  const activeRuleNeedsCleanup =
    activeRule !== null &&
    !isStyleRuleApplicable(activeRule, activeMode, config?.cleanupEnabled, { cleanupOnDevice });

  const notice = !applicable
    ? activeRuleNeedsCleanup
      ? 'Custom styles and tones require Cloud or Bring Your Own Key with Text Cleanup turned on. Raw rules and language overrides still apply.'
      : 'Tones and custom styles require Cloud or Bring Your Own Key with Text Cleanup turned on. Your choice is saved.'
    : hasCustomPrompt
      ? rules.length > 0
        ? "You're using a custom cleanup prompt, so built-in tones don't apply. Explicit custom rules still override it."
        : "You're using a custom cleanup prompt, so tone isn't applied to your dictations. Your choice is saved and will apply if you reset the prompt to the default."
      : null;

  const atRuleLimit = rules.length >= MAX_STYLE_RULES;

  const existingNames = useMemo(
    () =>
      rules
        .filter((rule) => rule.id !== editingRule?.id)
        .map((rule) => rule.name.trim().toLowerCase()),
    [rules, editingRule?.id],
  );

  const onSelectTone = useCallback((tone: KeyboardTone): void => {
    safeHaptics('selection');
    setKeyboardTone(tone);
  }, []);

  const onSelectRule = useCallback((rule: KeyboardStyleRule): void => {
    safeHaptics('selection');
    if (!rule.enabled) {
      setEditingRule(rule);
      setSheetVisible(true);
      return;
    }
    setActiveKeyboardStyleRule(rule.id);
  }, []);

  const openNewRule = useCallback((): void => {
    if (atRuleLimit) return;
    safeHaptics('selection');
    setEditingRule(null);
    setSheetVisible(true);
  }, [atRuleLimit]);

  const openEditRule = useCallback((rule: KeyboardStyleRule): void => {
    safeHaptics('selection');
    setEditingRule(rule);
    setSheetVisible(true);
  }, []);

  const handleSaveRule = useCallback(
    (nextRule: KeyboardStyleRule): void => {
      const exists = rules.some((rule) => rule.id === nextRule.id);
      const updated = exists
        ? rules.map((rule) => (rule.id === nextRule.id ? nextRule : rule))
        : [nextRule, ...rules];
      const nextActiveId = !exists && nextRule.enabled ? nextRule.id : undefined;
      saveKeyboardStyleRules(updated, nextActiveId);
    },
    [rules],
  );

  const handleDeleteRule = useCallback(
    (ruleId: string): void => {
      const updated = rules.filter((rule) => rule.id !== ruleId);
      const nextActiveId = activeRule?.id === ruleId ? null : undefined;
      saveKeyboardStyleRules(updated, nextActiveId);
    },
    [rules, activeRule?.id],
  );

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen>
        <View className="mx-4 mb-2 px-4">
          <Text className="text-[13px] text-secondaryLabel">
            Steers how your keyboard dictations sound and behave. Switch between tones and custom
            rules anytime from the keyboard menu.
          </Text>
        </View>

        {showPreview ? <StylePreview tone={selectedTone} activeRule={activeRule} /> : null}

        {notice ? (
          <View className="mx-4 mb-3" style={styles.continuous}>
            <View className="rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-4 py-3">
              <Text className="text-[13px] text-secondaryLabel">{notice}</Text>
            </View>
          </View>
        ) : null}

        <SettingsSection title="Custom Rules">
          {rules.map((rule) => {
            const selected = activeRule?.id === rule.id;
            const summary = rule.enabled
              ? summarizeStyleRule(rule)
              : `Off · ${summarizeStyleRule(rule)}`;
            // Render row body and Edit button as sibling Pressables (not nested) so VoiceOver
            // can focus both independently and taps on Edit never accidentally activate the rule.
            return (
              <View
                key={rule.id}
                className={`min-h-[50px] flex-row items-center pl-4 pr-2 ${rule.enabled ? '' : 'opacity-60'}`}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${rule.name}, ${summary}`}
                  onPress={() => onSelectRule(rule)}
                  className="flex-1 flex-row items-center py-2.5 pr-2 active:opacity-70"
                >
                  <View className="mr-3 w-[22px] items-center justify-center">
                    <SystemIcon
                      name={rule.style.mode === 'raw' ? 'text.quote' : 'slider.horizontal.3'}
                      mdName={rule.style.mode === 'raw' ? 'Quote' : 'SlidersHorizontal'}
                      size={20}
                      color="secondaryLabel"
                    />
                  </View>
                  <View className="min-w-0 flex-1 pr-2">
                    <Text className="text-[17px] leading-[22px] text-label" numberOfLines={1}>
                      {rule.name}
                    </Text>
                    <Text className="mt-0.5 text-[13px] text-secondaryLabel" numberOfLines={2}>
                      {summary}
                    </Text>
                  </View>
                  {selected ? (
                    <SystemIcon name="checkmark" mdName="Check" size={18} color="systemBlue" />
                  ) : null}
                </Pressable>
                <Pressable
                  testID={`edit-style-rule-${rule.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${rule.name}`}
                  onPress={() => openEditRule(rule)}
                  style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}
                  className="h-11 w-11 items-center justify-center"
                >
                  <SystemIcon name="pencil" mdName="Pencil" size={17} color="secondaryLabel" />
                </Pressable>
              </View>
            );
          })}
          {!atRuleLimit ? (
            <SettingsRow
              iconStyle="line"
              icon="plus.circle"
              mdIcon="PlusCircle"
              title="Add Custom Rule"
              description={
                rules.length === 0
                  ? 'Custom instructions, raw dictation, or language overrides'
                  : undefined
              }
              onPress={openNewRule}
              showChevron={false}
            />
          ) : null}
        </SettingsSection>
        <View className="mx-4 -mt-3 mb-4 px-4">
          <Text className="text-[12px] text-secondaryLabel">
            {atRuleLimit
              ? `You can save up to ${MAX_STYLE_RULES} custom rules.`
              : 'Reusable styles with custom writing instructions, raw mode, or language and translation overrides.'}
          </Text>
        </View>

        <SettingsSection title="Tone">
          {KEYBOARD_TONES.map((tone) => {
            const selected = activeRule === null && selectedTone === tone.value;
            return (
              <SettingsRow
                key={tone.value}
                iconStyle="line"
                icon="textformat"
                mdIcon="Type"
                title={tone.label}
                description={tone.description}
                onPress={() => onSelectTone(tone.value)}
                selected={selected}
                rightElement={
                  selected ? (
                    <SystemIcon name="checkmark" mdName="Check" size={18} color="systemBlue" />
                  ) : undefined
                }
                showChevron={false}
              />
            );
          })}
        </SettingsSection>
      </SettingsScreen>

      <StyleRuleSheet
        visible={sheetVisible}
        onClose={() => setSheetVisible(false)}
        initial={editingRule}
        existingNames={existingNames}
        onSubmit={handleSaveRule}
        onDelete={handleDeleteRule}
      />
    </View>
  );
}

export default function KeyboardToneScreen() {
  return <KeyboardToneSettings />;
}

const styles = StyleSheet.create({
  continuous: {
    borderCurve: 'continuous',
  },
});
