import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useFocusEffect } from 'expo-router';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { StyleRuleSheet } from '@/components/features/StyleRuleSheet';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_INDICATOR, SPRING_SNAPPY, useReducedMotionFlag } from '@/hooks/useMotion';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { cloudAccessFor, cloudCleanupNeedsAccount, workflowSelection } from '@/lib/aiWorkflows';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import {
  MAX_STYLE_RULES,
  findActiveStyleRule,
  isStyleRuleApplicable,
  normalizeStyleRules,
  summarizeStyleRule,
} from '@/lib/keyboardStyleRules';
import {
  reconcileKeyboardToneFromAppGroup,
  saveKeyboardStyleRules,
  setActiveKeyboardStyleRule,
  setKeyboardTone,
} from '@/lib/keyboardToneSync';
import { translationLabel } from '@/lib/keyboardTranslation';
import { resolveCustomPrompt } from '@/config/prompts/registry';
import { safeHaptics } from '@/lib/utils';
import type { KeyboardStyleRule, KeyboardTone } from '@/types';

// Ordered along a natural formality-to-energy spectrum for the stepped slider.
const SLIDER_TONE_ORDER: readonly KeyboardTone[] = [
  'formal',
  'default',
  'casual',
  'very_casual',
  'excited',
];

const SHORT_SLIDER_LABELS: Record<KeyboardTone, string> = {
  formal: 'Formal',
  default: 'Balanced',
  casual: 'Casual',
  very_casual: 'Very\nCasual',
  excited: 'Excited',
};

// One sentence as dictated, and how each tone's cleanup writes it.
const PREVIEW_SPOKEN = "hey can we move the design sync to thursday i'll send the agenda tonight";
const PREVIEW_WRITTEN: Record<KeyboardTone, string> = {
  default: "Hey, can we move the design sync to Thursday? I'll send the agenda tonight.",
  formal:
    'Hello, would it be possible to move the design sync to Thursday? I will send the agenda this evening.',
  casual: "Hey, can we push the design sync to Thursday? I'll send the agenda tonight.",
  very_casual: "hey can we push design sync to thursday? i'll send the agenda tonight",
  excited: "Hey! Can we move the design sync to Thursday? I'll send the agenda tonight!",
};

const THUMB_SIZE = 26;
const TRACK_HEIGHT = 6;
const TICK_SIZE = 6;

const TONE_BY_VALUE = new Map(KEYBOARD_TONES.map((t) => [t.value, t]));

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function ruleOverridePills(rule: KeyboardStyleRule): string[] {
  const pills: string[] = [];
  if (rule.overrides?.language) {
    pills.push(
      rule.overrides.language === 'auto'
        ? 'Spoken: Auto'
        : `Spoken: ${translationLabel(rule.overrides.language)}`,
    );
  }
  if (rule.overrides?.translationTarget === 'off') {
    pills.push('Translate: Off');
  } else if (rule.overrides?.translationTarget) {
    pills.push(`Translate → ${translationLabel(rule.overrides.translationTarget)}`);
  }
  return pills;
}

function previewTextForStyle(tone: KeyboardTone, activeRule: KeyboardStyleRule | null): string {
  if (!activeRule) return PREVIEW_WRITTEN[tone];
  switch (activeRule.style.mode) {
    case 'raw':
      return PREVIEW_SPOKEN;
    case 'preset':
      return PREVIEW_WRITTEN[activeRule.style.tone];
    case 'custom':
      return `Custom style: "${activeRule.style.instruction}"`;
    default:
      return PREVIEW_WRITTEN.default;
  }
}

function TonePreviewCard({
  tone,
  activeRule,
}: {
  tone: KeyboardTone;
  activeRule: KeyboardStyleRule | null;
}) {
  const { isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const toneInfo = TONE_BY_VALUE.get(tone);
  const badgeLabel = activeRule ? activeRule.name : (toneInfo?.label ?? 'Balanced');
  const previewText = previewTextForStyle(tone, activeRule);
  const overridePills = activeRule ? ruleOverridePills(activeRule) : [];
  const isCustomInstruction = activeRule?.style.mode === 'custom';
  const morph = useRef(new Animated.Value(1)).current;
  const previewKey = activeRule ? `rule:${activeRule.id}:${previewText}` : `tone:${tone}`;
  const prevKey = useRef(previewKey);

  useEffect(() => {
    if (prevKey.current === previewKey) return;
    prevKey.current = previewKey;
    if (reducedMotion) {
      morph.setValue(1);
      return;
    }
    morph.setValue(0);
    Animated.timing(morph, {
      toValue: 1,
      duration: 170,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [morph, previewKey, reducedMotion]);

  const writtenStyle = {
    opacity: morph.interpolate({ inputRange: [0, 1], outputRange: [0.25, 1] }),
    transform: [
      {
        translateY: morph.interpolate({ inputRange: [0, 1], outputRange: [4, 0] }),
      },
    ],
  };

  return (
    <View
      style={[{ borderRadius: CARD_RADIUS, borderCurve: 'continuous' }, !isDark && CARD_SHADOW]}
      className="mx-4 mb-4 bg-surface-primary"
    >
      <View
        style={{ borderCurve: 'continuous' }}
        className="overflow-hidden rounded-[16px] border border-border-default px-4 py-4"
      >
        <View className="gap-1.5">
          <Text className="text-[11px] font-semibold uppercase tracking-wider text-tertiaryLabel">
            You say
          </Text>
          <Text className="text-[15px] leading-[21px] text-secondaryLabel">
            &ldquo;{PREVIEW_SPOKEN}&rdquo;
          </Text>
        </View>

        <View className="my-3.5 bg-border-default" style={{ height: StyleSheet.hairlineWidth }} />

        <View className="gap-2">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-[11px] font-semibold uppercase tracking-wider text-brand-text">
              {activeRule?.style.mode === 'raw' ? 'OpenWhispr inserts raw' : 'OpenWhispr writes'}
            </Text>
            <View
              style={{ borderCurve: 'continuous' }}
              className={`max-w-[55%] shrink rounded-full border px-2.5 py-0.5 ${
                activeRule
                  ? 'border-accent-solid/25 bg-accent-solid/10'
                  : 'border-brand-border bg-brand-surface'
              }`}
            >
              <Text
                numberOfLines={1}
                className={`text-[11px] font-semibold ${
                  activeRule ? 'text-accent-text' : 'text-brand-text'
                }`}
              >
                {badgeLabel}
              </Text>
            </View>
          </View>
          <Animated.View style={[styles.previewTextWrap, writtenStyle]}>
            <Text
              testID="tone-preview-written"
              numberOfLines={isCustomInstruction ? 3 : undefined}
              className={`text-[16px] font-medium leading-[23px] ${
                isCustomInstruction ? 'italic text-secondaryLabel' : 'text-label'
              }`}
            >
              {previewText}
            </Text>
          </Animated.View>
          {overridePills.length > 0 ? (
            <View className="mt-0.5 flex-row flex-wrap gap-1.5">
              {overridePills.map((pill) => (
                <View
                  key={pill}
                  style={{ borderCurve: 'continuous' }}
                  className="rounded-full border border-border-default bg-surface-secondary px-2.5 py-0.5"
                >
                  <Text className="text-[11px] font-medium text-secondaryLabel">{pill}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function ToneSliderCard({
  activeTone,
  overriddenByRuleName,
  onPreviewChange,
  onCommit,
  onDraggingChange,
}: {
  activeTone: KeyboardTone;
  overriddenByRuleName: string | null;
  onPreviewChange: (tone: KeyboardTone) => void;
  onCommit: (tone: KeyboardTone) => void;
  onDraggingChange: (dragging: boolean) => void;
}) {
  const { palette, isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const [trackWidth, setTrackWidth] = useState(0);

  const count = SLIDER_TONE_ORDER.length;
  const maxIndex = count - 1;
  const activeIndex = Math.max(0, SLIDER_TONE_ORDER.indexOf(activeTone));
  const activeInfo = TONE_BY_VALUE.get(activeTone) ?? KEYBOARD_TONES[0];
  const dimmedByRule = Boolean(overriddenByRuleName);

  // Progress runs 0..1 across the track so both the fill bar and thumb move on the native driver.
  const progress = useRef(new Animated.Value(activeIndex / maxIndex)).current;
  const thumbScale = useRef(new Animated.Value(1)).current;
  const draggingRef = useRef(false);
  const dimmedByRuleRef = useRef(dimmedByRule);
  const trackWidthRef = useRef(0);
  const dragStartIndexRef = useRef(activeIndex);
  const lastIndexRef = useRef(activeIndex);
  const onPreviewRef = useRef(onPreviewChange);
  const onCommitRef = useRef(onCommit);
  const onDraggingRef = useRef(onDraggingChange);

  dimmedByRuleRef.current = dimmedByRule;
  onPreviewRef.current = onPreviewChange;
  onCommitRef.current = onCommit;
  onDraggingRef.current = onDraggingChange;
  trackWidthRef.current = trackWidth;

  useEffect(() => {
    if (draggingRef.current) return;
    lastIndexRef.current = activeIndex;
    const toValue = activeIndex / maxIndex;
    if (reducedMotion) {
      progress.setValue(toValue);
      return;
    }
    Animated.spring(progress, {
      toValue,
      ...SPRING_INDICATOR,
    }).start();
  }, [activeIndex, maxIndex, progress, reducedMotion]);

  const setDragging = useCallback(
    (next: boolean) => {
      draggingRef.current = next;
      onDraggingRef.current(next);
      if (reducedMotion) {
        thumbScale.setValue(1);
        return;
      }
      Animated.spring(thumbScale, {
        toValue: next ? 1.14 : 1,
        ...SPRING_SNAPPY,
      }).start();
    },
    [reducedMotion, thumbScale],
  );

  const snapAndCommit = useCallback(
    (index: number) => {
      const clampedIndex = clamp(index, 0, maxIndex);
      const tone = SLIDER_TONE_ORDER[clampedIndex];
      const toValue = clampedIndex / maxIndex;
      if (reducedMotion) {
        progress.setValue(toValue);
      } else {
        Animated.spring(progress, {
          toValue,
          ...SPRING_INDICATOR,
        }).start();
      }
      onCommitRef.current(tone);
    },
    [maxIndex, progress, reducedMotion],
  );

  const sliderGesture = useMemo(() => {
    const updateFromX = (rawX: number) => {
      const width = trackWidthRef.current;
      if (width <= 0) return;
      const x = clamp(rawX - THUMB_SIZE / 2, 0, width);
      const ratio = x / width;
      progress.setValue(ratio);
      const nextIndex = clamp(Math.round(ratio * maxIndex), 0, maxIndex);
      if (nextIndex !== lastIndexRef.current) {
        lastIndexRef.current = nextIndex;
        safeHaptics('selection');
        onPreviewRef.current(SLIDER_TONE_ORDER[nextIndex]);
      }
    };

    const pan = Gesture.Pan()
      .activeOffsetX([-8, 8])
      .failOffsetY([-10, 10])
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart((event) => {
        if (trackWidthRef.current <= 0) return;
        dragStartIndexRef.current = lastIndexRef.current;
        setDragging(true);
        updateFromX(event.x);
      })
      .onUpdate((event) => {
        if (!draggingRef.current) return;
        updateFromX(event.x);
      })
      .onEnd((_event, success) => {
        if (!success || !draggingRef.current) return;
        setDragging(false);
        snapAndCommit(lastIndexRef.current);
      })
      .onFinalize(() => {
        if (!draggingRef.current) return;
        setDragging(false);
        const originalIndex = dragStartIndexRef.current;
        lastIndexRef.current = originalIndex;
        const toValue = originalIndex / maxIndex;
        if (reducedMotion) {
          progress.setValue(toValue);
        } else {
          Animated.spring(progress, {
            toValue,
            ...SPRING_INDICATOR,
          }).start();
        }
        onPreviewRef.current(SLIDER_TONE_ORDER[originalIndex]);
      });

    const tap = Gesture.Tap()
      .maxDistance(12)
      .runOnJS(true)
      .onEnd((event, success) => {
        const width = trackWidthRef.current;
        if (!success || width <= 0) return;
        const x = clamp(event.x - THUMB_SIZE / 2, 0, width);
        const nextIndex = clamp(Math.round((x / width) * maxIndex), 0, maxIndex);
        if (nextIndex !== lastIndexRef.current || dimmedByRuleRef.current) {
          safeHaptics('selection');
        }
        lastIndexRef.current = nextIndex;
        onPreviewRef.current(SLIDER_TONE_ORDER[nextIndex]);
        snapAndCommit(nextIndex);
      });

    return Gesture.Race(pan, tap);
  }, [maxIndex, progress, reducedMotion, setDragging, snapAndCommit]);

  const handleTrackLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && nextWidth !== trackWidth) {
      setTrackWidth(nextWidth);
    }
  };

  const handleStopPress = (index: number) => {
    const tone = SLIDER_TONE_ORDER[index];
    if (index !== lastIndexRef.current || dimmedByRule) {
      safeHaptics('selection');
    }
    lastIndexRef.current = index;
    onPreviewChange(tone);
    snapAndCommit(index);
  };

  const thumbTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, trackWidth],
  });

  const fillTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [-trackWidth / 2, 0],
  });

  return (
    <View
      style={[{ borderRadius: CARD_RADIUS, borderCurve: 'continuous' }, !isDark && CARD_SHADOW]}
      className="mx-4 mb-5 bg-surface-primary"
    >
      <View
        style={{ borderCurve: 'continuous' }}
        className="rounded-[16px] border border-border-default px-4 pb-3.5 pt-4"
      >
        <View className="mb-4 flex-row items-start justify-between gap-2">
          <View className="min-w-0 flex-1">
            <Text className="text-[18px] font-semibold text-label">{activeInfo.label}</Text>
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">
              {overriddenByRuleName
                ? `Overridden by ${overriddenByRuleName} — tap or drag to switch back`
                : activeInfo.description}
            </Text>
          </View>
        </View>

        <GestureDetector gesture={sliderGesture}>
          <View
            testID="tone-slider"
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel="Tone"
            accessibilityHint={
              overriddenByRuleName
                ? `Currently overridden by ${overriddenByRuleName}. Adjust to switch back to a built-in tone.`
                : undefined
            }
            accessibilityValue={{
              text: activeInfo.label,
              min: 0,
              max: maxIndex,
              now: activeIndex,
            }}
            accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === 'increment' && activeIndex < maxIndex) {
                handleStopPress(activeIndex + 1);
              } else if (event.nativeEvent.actionName === 'decrement' && activeIndex > 0) {
                handleStopPress(activeIndex - 1);
              }
            }}
            style={[styles.sliderTouchArea, dimmedByRule && styles.sliderMuted]}
          >
            <View onLayout={handleTrackLayout} pointerEvents="none" style={styles.trackContainer}>
              <View style={[styles.track, { backgroundColor: palette.surfaceTertiary }]}>
                {trackWidth > 0 ? (
                  <Animated.View
                    style={[
                      styles.trackFill,
                      {
                        width: trackWidth,
                        backgroundColor: palette.brandSolid,
                        transform: [{ translateX: fillTranslateX }, { scaleX: progress }],
                      },
                    ]}
                  />
                ) : null}
              </View>

              {trackWidth > 0
                ? SLIDER_TONE_ORDER.map((tone, index) => {
                    const inset = TRACK_HEIGHT / 2;
                    const usable = Math.max(0, trackWidth - inset * 2);
                    const left = inset + (index / maxIndex) * usable - TICK_SIZE / 2;
                    const passed = index <= activeIndex;
                    return (
                      <View
                        key={tone}
                        style={[
                          styles.tick,
                          {
                            left,
                            backgroundColor: passed ? palette.textOnSolid : palette.textTertiary,
                            opacity: passed ? 0.65 : 0.45,
                          },
                        ]}
                      />
                    );
                  })
                : null}

              {trackWidth > 0 ? (
                <Animated.View
                  style={[
                    styles.thumb,
                    {
                      backgroundColor: '#FFFFFF',
                      borderColor: palette.brandSolid,
                      transform: [{ translateX: thumbTranslateX }, { scale: thumbScale }],
                    },
                  ]}
                />
              ) : null}
            </View>
          </View>
        </GestureDetector>

        <View className="mt-1 flex-row items-start justify-between">
          {SLIDER_TONE_ORDER.map((tone, index) => {
            const isSelected = !dimmedByRule && index === activeIndex;
            const info = TONE_BY_VALUE.get(tone);
            return (
              <Pressable
                key={tone}
                testID={`tone-stop-${tone}`}
                onPress={() => handleStopPress(index)}
                accessibilityRole="button"
                accessibilityLabel={info?.label ?? tone}
                accessibilityState={{ selected: isSelected }}
                hitSlop={6}
                className="flex-1 items-center py-1 active:opacity-70"
              >
                <Text
                  className={`text-center text-[11px] leading-[14px] ${
                    isSelected ? 'font-semibold text-brand-text' : 'font-medium text-tertiaryLabel'
                  }`}
                >
                  {SHORT_SLIDER_LABELS[tone]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

/** The tone & custom style picker: Account → Keyboard → Style, and My Style → Style. */
export function KeyboardToneSettings({ showPreview = true }: { showPreview?: boolean }) {
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const user = useAuthStore((state) => state.user);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [editingRule, setEditingRule] = useState<KeyboardStyleRule | null>(null);

  useFocusEffect(
    useCallback(() => {
      reconcileKeyboardToneFromAppGroup().catch(() => {});
    }, []),
  );

  const savedTone: KeyboardTone = config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
  const rules = useMemo(
    () => normalizeStyleRules(config?.keyboardStyleRules),
    [config?.keyboardStyleRules],
  );
  const activeRule = useMemo(
    () => findActiveStyleRule(rules, config?.activeKeyboardStyleRuleId),
    [rules, config?.activeKeyboardStyleRuleId],
  );

  const [previewTone, setPreviewTone] = useState<KeyboardTone>(savedTone);
  const [dragging, setDragging] = useState(false);
  const [suppressedRuleId, setSuppressedRuleId] = useState<string | null>(null);
  const prevSavedToneRef = useRef<KeyboardTone>(savedTone);

  // Only mirror external config updates when savedTone itself changes, so
  // releasing a drag never snaps previewTone back while saveConfig is in flight.
  useEffect(() => {
    if (prevSavedToneRef.current === savedTone) return;
    prevSavedToneRef.current = savedTone;
    if (!dragging) {
      setPreviewTone(savedTone);
    }
  }, [dragging, savedTone]);

  // Clear the optimistic rule suppression once config catches up (activeRule cleared or changed).
  useEffect(() => {
    if (suppressedRuleId && activeRule?.id !== suppressedRuleId) {
      setSuppressedRuleId(null);
    }
  }, [activeRule?.id, suppressedRuleId]);

  const cloudAccess = cloudAccessFor(user);
  const cleanupMode = cloudCleanupNeedsAccount(config, activeMode, cloudAccess)
    ? null
    : workflowSelection(config, 'cleanup', activeMode, cloudAccess).mode;
  const applicable = isToneApplicable(cleanupMode, config?.cleanupEnabled);
  const hasCustomPrompt = useCustomPromptsStore(
    (state) => resolveCustomPrompt(state.customPrompts.cleanup) !== undefined,
  );
  const activeRuleNeedsCleanup =
    activeRule !== null && !isStyleRuleApplicable(activeRule, cleanupMode, config?.cleanupEnabled);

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

  const handleCommitTone = useCallback(
    (tone: KeyboardTone): void => {
      setSuppressedRuleId(activeRule?.id ?? null);
      setPreviewTone(tone);
      setKeyboardTone(tone);
    },
    [activeRule?.id],
  );

  const handleSelectRule = useCallback((rule: KeyboardStyleRule): void => {
    safeHaptics('selection');
    if (!rule.enabled) {
      setEditingRule(rule);
      setSheetVisible(true);
      return;
    }
    setSuppressedRuleId(null);
    setActiveKeyboardStyleRule(rule.id);
  }, []);

  const openNewRule = useCallback((): void => {
    safeHaptics('selection');
    setEditingRule(null);
    setSheetVisible(true);
  }, []);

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

  // While dragging or awaiting tone commit persistence, hide the overridden rule so releasing
  // the slider never flashes the previous custom rule back in for a frame.
  const effectiveActiveRule = activeRule && activeRule.id !== suppressedRuleId ? activeRule : null;
  const displayedRule = dragging ? null : effectiveActiveRule;

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen scrollEnabled={!dragging}>
        {showPreview ? <TonePreviewCard tone={previewTone} activeRule={displayedRule} /> : null}

        <ToneSliderCard
          activeTone={previewTone}
          overriddenByRuleName={displayedRule?.name ?? null}
          onPreviewChange={setPreviewTone}
          onCommit={handleCommitTone}
          onDraggingChange={setDragging}
        />

        <SettingsSection title="Custom Rules">
          {rules.map((rule) => {
            const selected = effectiveActiveRule?.id === rule.id;
            const summary = rule.enabled
              ? summarizeStyleRule(rule)
              : `Off · ${summarizeStyleRule(rule)}`;
            // Render row body and Edit button as sibling Pressables (not nested) so VoiceOver
            // can focus both independently and taps on Edit never accidentally activate the rule.
            return (
              <View
                key={rule.id}
                className={`min-h-[54px] flex-row items-center pl-4 pr-2 ${
                  selected ? 'bg-brand/10' : ''
                } ${rule.enabled ? '' : 'opacity-60'}`}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${rule.name}, ${summary}`}
                  onPress={() => handleSelectRule(rule)}
                  className="flex-1 flex-row items-center gap-3.5 py-3 pr-2 active:opacity-70"
                >
                  <View className="h-6 w-6 items-center justify-center">
                    <SystemIcon
                      name={rule.style.mode === 'raw' ? 'text.quote' : 'slider.horizontal.3'}
                      mdName={rule.style.mode === 'raw' ? 'Quote' : 'SlidersHorizontal'}
                      size={20}
                      color={selected ? 'brandSolid' : 'secondaryLabel'}
                    />
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text className="text-[16px] font-medium text-label" numberOfLines={1}>
                      {rule.name}
                    </Text>
                    <Text className="mt-0.5 text-[13px] text-secondaryLabel" numberOfLines={2}>
                      {summary}
                    </Text>
                  </View>
                  {selected ? (
                    <SystemIcon
                      name="checkmark.circle.fill"
                      mdName="CheckCircle2"
                      size={20}
                      color="brandSolid"
                    />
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
                  <SystemIcon name="pencil" mdName="Pencil" size={16} color="secondaryLabel" />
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
                  : 'Create another preset for the keyboard menu'
              }
              onPress={openNewRule}
              showChevron={false}
            />
          ) : null}
        </SettingsSection>

        {notice ? (
          <View className="mx-4 mb-3">
            <View
              style={{ borderCurve: 'continuous' }}
              className="flex-row items-start gap-2.5 rounded-[14px] border border-amber-border bg-amber-surface px-3.5 py-3"
            >
              <View className="mt-0.5">
                <SystemIcon name="info.circle" mdName="Info" size={15} color="amberSolid" />
              </View>
              <Text className="flex-1 text-[13px] leading-[18px] text-amber-text">{notice}</Text>
            </View>
          </View>
        ) : null}

        <Text className="mx-5 mt-1 text-[12.5px] leading-[18px] text-tertiaryLabel">
          Applies to keyboard dictation only — switch between built-in tones and custom rules
          anytime from the keyboard menu.
        </Text>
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
  return <KeyboardToneSettings showPreview />;
}

const styles = StyleSheet.create({
  previewTextWrap: {
    minHeight: 46,
  },
  sliderTouchArea: {
    height: 44,
    justifyContent: 'center',
    paddingHorizontal: THUMB_SIZE / 2,
  },
  sliderMuted: {
    opacity: 0.55,
  },
  trackContainer: {
    height: TRACK_HEIGHT,
    justifyContent: 'center',
  },
  track: {
    height: TRACK_HEIGHT,
    borderRadius: TRACK_HEIGHT / 2,
    overflow: 'hidden',
  },
  trackFill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: TRACK_HEIGHT / 2,
  },
  tick: {
    position: 'absolute',
    width: TICK_SIZE,
    height: TICK_SIZE,
    borderRadius: TICK_SIZE / 2,
  },
  thumb: {
    position: 'absolute',
    left: -THUMB_SIZE / 2,
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: THUMB_SIZE / 2,
    borderWidth: 2,
    boxShadow: '0px 2px 6px rgba(0, 0, 0, 0.22)',
  },
});
