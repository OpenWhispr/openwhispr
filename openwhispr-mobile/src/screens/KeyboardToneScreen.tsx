import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_INDICATOR, SPRING_SNAPPY, useReducedMotionFlag } from '@/hooks/useMotion';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import { setKeyboardTone } from '@/lib/keyboardToneSync';
import { resolveCustomPrompt } from '@/config/prompts/registry';
import { safeHaptics } from '@/lib/utils';
import type { KeyboardTone } from '@/types';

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

function TonePreviewCard({ tone }: { tone: KeyboardTone }) {
  const { isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const toneInfo = TONE_BY_VALUE.get(tone);
  const morph = useRef(new Animated.Value(1)).current;
  const prevTone = useRef(tone);

  useEffect(() => {
    if (prevTone.current === tone) return;
    prevTone.current = tone;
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
  }, [morph, reducedMotion, tone]);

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
              OpenWhispr writes
            </Text>
            <View
              style={{ borderCurve: 'continuous' }}
              className="rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5"
            >
              <Text className="text-[11px] font-semibold text-brand-text">
                {toneInfo?.label ?? 'Balanced'}
              </Text>
            </View>
          </View>
          <Animated.View style={[styles.previewTextWrap, writtenStyle]}>
            <Text
              testID="tone-preview-written"
              className="text-[16px] font-medium leading-[23px] text-label"
            >
              {PREVIEW_WRITTEN[tone]}
            </Text>
          </Animated.View>
        </View>
      </View>
    </View>
  );
}

function ToneSliderCard({
  activeTone,
  onPreviewChange,
  onCommit,
  onDraggingChange,
}: {
  activeTone: KeyboardTone;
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

  // Progress runs 0..1 across the track so both the fill bar and thumb move on the native driver.
  const progress = useRef(new Animated.Value(activeIndex / maxIndex)).current;
  const thumbScale = useRef(new Animated.Value(1)).current;
  const draggingRef = useRef(false);
  const trackWidthRef = useRef(0);
  const startXRef = useRef(0);
  const dragStartIndexRef = useRef(activeIndex);
  const lastIndexRef = useRef(activeIndex);
  const onPreviewRef = useRef(onPreviewChange);
  const onCommitRef = useRef(onCommit);
  const onDraggingRef = useRef(onDraggingChange);

  onPreviewRef.current = onPreviewChange;
  onCommitRef.current = onCommit;
  onDraggingRef.current = onDraggingChange;
  trackWidthRef.current = trackWidth;

  useEffect(() => {
    lastIndexRef.current = activeIndex;
    if (draggingRef.current) return;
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

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 4,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          const width = trackWidthRef.current;
          if (width <= 0) return;
          dragStartIndexRef.current = lastIndexRef.current;
          setDragging(true);
          const x = clamp(evt.nativeEvent.locationX - THUMB_SIZE / 2, 0, width);
          startXRef.current = x;
          const ratio = x / width;
          progress.setValue(ratio);
          const nextIndex = clamp(Math.round(ratio * maxIndex), 0, maxIndex);
          if (nextIndex !== lastIndexRef.current) {
            lastIndexRef.current = nextIndex;
            safeHaptics('selection');
            onPreviewRef.current(SLIDER_TONE_ORDER[nextIndex]);
          }
        },
        onPanResponderMove: (_, gesture) => {
          const width = trackWidthRef.current;
          if (!draggingRef.current || width <= 0) return;
          const x = clamp(startXRef.current + gesture.dx, 0, width);
          const ratio = x / width;
          progress.setValue(ratio);
          const nextIndex = clamp(Math.round(ratio * maxIndex), 0, maxIndex);
          if (nextIndex !== lastIndexRef.current) {
            lastIndexRef.current = nextIndex;
            safeHaptics('selection');
            onPreviewRef.current(SLIDER_TONE_ORDER[nextIndex]);
          }
        },
        onPanResponderRelease: () => {
          if (!draggingRef.current) return;
          setDragging(false);
          snapAndCommit(lastIndexRef.current);
        },
        onPanResponderTerminate: () => {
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
        },
      }),
    [maxIndex, progress, reducedMotion, setDragging, snapAndCommit],
  );

  const handleTrackLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && nextWidth !== trackWidth) {
      setTrackWidth(nextWidth);
    }
  };

  const handleStopPress = (index: number) => {
    const tone = SLIDER_TONE_ORDER[index];
    if (index !== lastIndexRef.current) {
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
      className="mx-4 mb-3 bg-surface-primary"
    >
      <View
        style={{ borderCurve: 'continuous' }}
        className="rounded-[16px] border border-border-default px-4 pb-3.5 pt-4"
      >
        <View className="mb-4 flex-row items-baseline justify-between gap-2">
          <View className="min-w-0 flex-1">
            <Text className="text-[18px] font-semibold text-label">{activeInfo.label}</Text>
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">{activeInfo.description}</Text>
          </View>
        </View>

        <View
          testID="tone-slider"
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Tone"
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
          style={styles.sliderTouchArea}
          {...panResponder.panHandlers}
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
                          backgroundColor: passed ? palette.surfacePrimary : palette.textTertiary,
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

        <View className="mt-1 flex-row items-start justify-between">
          {SLIDER_TONE_ORDER.map((tone, index) => {
            const isSelected = index === activeIndex;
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

/** The tone picker: Account → Keyboard → Keyboard Tone, and My Style → Style. */
export function KeyboardToneSettings({ showPreview = true }: { showPreview?: boolean }) {
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);

  const savedTone: KeyboardTone = config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE;
  const [previewTone, setPreviewTone] = useState<KeyboardTone>(savedTone);
  const [dragging, setDragging] = useState(false);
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

  const applicable = isToneApplicable(activeMode, config?.cleanupEnabled);
  const hasCustomPrompt = useCustomPromptsStore(
    (state) => resolveCustomPrompt(state.customPrompts.cleanup) !== undefined,
  );
  const notice = !applicable
    ? 'Tone requires Cloud mode with Text Cleanup turned on. Your choice is saved.'
    : hasCustomPrompt
      ? "You're using a custom cleanup prompt, so tone isn't applied to your dictations. Your choice is saved and will apply if you reset the prompt to the default."
      : null;

  const handleCommit = useCallback((tone: KeyboardTone): void => {
    setPreviewTone(tone);
    setKeyboardTone(tone);
  }, []);

  return (
    <View className="flex-1 bg-systemBackground">
      <SettingsScreen scrollEnabled={!dragging}>
        {showPreview ? <TonePreviewCard tone={previewTone} /> : null}

        <ToneSliderCard
          activeTone={previewTone}
          onPreviewChange={setPreviewTone}
          onCommit={handleCommit}
          onDraggingChange={setDragging}
        />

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
          Applies to keyboard dictation only — personal recordings, uploaded files, and meetings
          stay untouched.
        </Text>
      </SettingsScreen>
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
