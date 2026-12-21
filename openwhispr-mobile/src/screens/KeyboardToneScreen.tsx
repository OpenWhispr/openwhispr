import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  Pressable,
  StyleSheet,
  useColorScheme,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { BRAND, iosColor } from '@/config/colors';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { KEYBOARD_TONES, DEFAULT_KEYBOARD_TONE, isToneApplicable } from '@/lib/keyboardTone';
import { setKeyboardTone } from '@/lib/keyboardToneSync';
import { resolveCustomPrompt } from '@/config/prompts/registry';
import { safeHaptics } from '@/lib/utils';
import type { KeyboardTone } from '@/types';

// Ordered from relaxed to polished, with high-energy Excited at the right end.
export const SLIDER_TONE_ORDER: readonly KeyboardTone[] = [
  'very_casual',
  'casual',
  'default',
  'formal',
  'excited',
];

const PREVIEW_SPOKEN =
  "hey i told sam i'm running late let's still grab dinner i'll be there by eight";

const PREVIEW_WRITTEN: Record<KeyboardTone, string> = {
  very_casual: "hey i told sam i'm running late, still down for dinner though, be there by 8",
  casual:
    "Hey! I told Sam I'm running late. Let's still grab dinner though, I'll be there by eight.",
  default: "Hey! I told Sam I'm running late, but let's still grab dinner. I'll be there by eight.",
  formal:
    'Hi, I let Sam know I am running late, though I would still like to meet for dinner. I will arrive by eight.',
  excited:
    "Hey! I told Sam I'm running late, but let's definitely still grab dinner! I'll be there by eight!",
};

const PILL_HEIGHT = 48;
const THUMB_SIZE = 36;
const THUMB_CORE_SIZE = 10;
const DETENT_SIZE = 6;

const SPRING_INDICATOR = {
  tension: 280,
  friction: 26,
  useNativeDriver: true,
} as const;

const SPRING_THUMB = {
  tension: 340,
  friction: 24,
  useNativeDriver: true,
} as const;

const TONE_BY_VALUE = new Map(KEYBOARD_TONES.map((t) => [t.value, t]));

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function ToneChatPreview({ tone }: { tone: KeyboardTone }) {
  const isDark = useColorScheme() === 'dark';
  const reducedMotion = useReducedMotion();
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
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [morph, reducedMotion, tone]);

  const bubbleTextStyle = {
    opacity: morph.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }),
    transform: [
      {
        translateY: morph.interpolate({ inputRange: [0, 1], outputRange: [3, 0] }),
      },
    ],
  };

  return (
    <View className="mx-4 mb-5 mt-2">
      <Text className="mb-2.5 text-center text-[12px] font-medium text-tertiaryLabel">
        Dictated: &ldquo;{PREVIEW_SPOKEN}&rdquo;
      </Text>

      <View className="items-end">
        <View
          style={[
            styles.chatBubble,
            { backgroundColor: BRAND },
            !isDark && styles.chatBubbleShadow,
          ]}
        >
          <Animated.View style={[styles.previewTextWrap, bubbleTextStyle]}>
            <Text testID="tone-preview-written" className="text-[16px] leading-[22px] text-white">
              {PREVIEW_WRITTEN[tone]}
            </Text>
          </Animated.View>
        </View>
      </View>
    </View>
  );
}

function TonePillSlider({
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
  const isDark = useColorScheme() === 'dark';
  const reducedMotion = useReducedMotion();
  const [pillWidth, setPillWidth] = useState(0);

  const count = SLIDER_TONE_ORDER.length;
  const maxIndex = count - 1;
  const activeIndex = Math.max(0, SLIDER_TONE_ORDER.indexOf(activeTone));
  const activeInfo = TONE_BY_VALUE.get(activeTone) ?? KEYBOARD_TONES[0];

  // With `count` equal flex:1 segments, stop 0..maxIndex centers sit at inset..pillWidth-inset.
  const inset = pillWidth / (count * 2);
  const usableWidth = Math.max(0, pillWidth - inset * 2);

  // Normalized 0..1 position across the detent span so the thumb runs on the native driver.
  const progress = useRef(new Animated.Value(activeIndex / maxIndex)).current;
  const thumbScale = useRef(new Animated.Value(1)).current;
  const labelFade = useRef(new Animated.Value(1)).current;
  const prevLabelTone = useRef(activeTone);
  const draggingRef = useRef(false);
  const insetRef = useRef(0);
  const usableWidthRef = useRef(0);
  const startXRef = useRef(0);
  const dragStartIndexRef = useRef(activeIndex);
  const lastIndexRef = useRef(activeIndex);
  const onPreviewRef = useRef(onPreviewChange);
  const onCommitRef = useRef(onCommit);
  const onDraggingRef = useRef(onDraggingChange);

  onPreviewRef.current = onPreviewChange;
  onCommitRef.current = onCommit;
  onDraggingRef.current = onDraggingChange;
  insetRef.current = inset;
  usableWidthRef.current = usableWidth;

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

  useEffect(() => {
    if (prevLabelTone.current === activeTone) return;
    prevLabelTone.current = activeTone;
    if (reducedMotion) {
      labelFade.setValue(1);
      return;
    }
    labelFade.setValue(0.35);
    Animated.timing(labelFade, {
      toValue: 1,
      duration: 140,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [activeTone, labelFade, reducedMotion]);

  const setDragging = useCallback(
    (next: boolean) => {
      draggingRef.current = next;
      onDraggingRef.current(next);
      if (reducedMotion) {
        thumbScale.setValue(1);
        return;
      }
      Animated.spring(thumbScale, {
        toValue: next ? 1.08 : 1,
        ...SPRING_THUMB,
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
        // Let quick taps fall through to the detent Pressables; claim horizontal drags.
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 4,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          const width = usableWidthRef.current;
          if (width <= 0) return;
          dragStartIndexRef.current = lastIndexRef.current;
          setDragging(true);
          const x = clamp(evt.nativeEvent.locationX - insetRef.current, 0, width);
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
          const width = usableWidthRef.current;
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

  const handlePillLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && nextWidth !== pillWidth) {
      setPillWidth(nextWidth);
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
    outputRange: [0, usableWidth],
  });

  const pillTrackBg = isDark ? '#24252C' : '#EAEAF0';
  const detentColor = isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(60, 60, 67, 0.28)';
  const thumbCoreColor = isDark ? '#1C1C1E' : BRAND;

  return (
    <View className="mx-4 mb-4">
      <View className="mb-2.5 flex-row items-baseline justify-between px-1">
        <Text className="text-[16px] font-semibold text-label">Tone</Text>
        <Animated.Text
          testID="tone-active-label"
          style={[styles.activeLabel, { opacity: labelFade }]}
          className="text-[15px] font-medium text-secondaryLabel"
        >
          {activeInfo.label}
        </Animated.Text>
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
      >
        <View
          onLayout={handlePillLayout}
          style={[
            styles.pillTrack,
            { backgroundColor: pillTrackBg, borderColor: iosColor('separator') },
          ]}
          {...panResponder.panHandlers}
        >
          {/* Five full-span tappable zones (zero dead gaps between detent dots) */}
          <View style={styles.detentsRow}>
            {SLIDER_TONE_ORDER.map((tone, index) => {
              const info = TONE_BY_VALUE.get(tone);
              const isSelected = index === activeIndex;
              return (
                <Pressable
                  key={tone}
                  testID={`tone-stop-${tone}`}
                  onPress={() => handleStopPress(index)}
                  accessibilityRole="button"
                  accessibilityLabel={info?.label ?? tone}
                  accessibilityState={{ selected: isSelected }}
                  style={styles.detentHitZone}
                >
                  <View style={[styles.detentDot, { backgroundColor: detentColor }]} />
                </Pressable>
              );
            })}
          </View>

          {/* Tactile ring-and-dot thumb */}
          {usableWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.thumb,
                {
                  left: inset - THUMB_SIZE / 2,
                  transform: [{ translateX: thumbTranslateX }, { scale: thumbScale }],
                },
              ]}
            >
              <View style={[styles.thumbCore, { backgroundColor: thumbCoreColor }]} />
            </Animated.View>
          ) : null}
        </View>
      </View>

      <View className="mt-2.5 flex-row items-center justify-between px-1">
        <Text className="flex-1 text-[13px] leading-[18px] text-secondaryLabel">
          {activeInfo.description}
        </Text>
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
        {showPreview ? <ToneChatPreview tone={previewTone} /> : null}

        <TonePillSlider
          activeTone={previewTone}
          onPreviewChange={setPreviewTone}
          onCommit={handleCommit}
          onDraggingChange={setDragging}
        />

        {notice ? (
          <View className="mx-4 mb-3">
            <View
              style={{ borderCurve: 'continuous' }}
              className="flex-row items-start gap-2.5 rounded-[14px] border border-separator bg-secondarySystemGroupedBackground px-3.5 py-3"
            >
              <View className="mt-0.5">
                <SystemIcon name="info.circle" mdName="Info" size={15} color="systemOrange" />
              </View>
              <Text className="flex-1 text-[13px] leading-[18px] text-secondaryLabel">
                {notice}
              </Text>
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
  chatBubble: {
    maxWidth: '92%',
    borderRadius: 20,
    borderBottomRightRadius: 6,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  chatBubbleShadow: {
    shadowColor: '#000000',
    shadowOpacity: 0.12,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  previewTextWrap: {
    minHeight: 66,
    justifyContent: 'center',
  },
  activeLabel: {
    textAlign: 'right',
  },
  pillTrack: {
    height: PILL_HEIGHT,
    borderRadius: PILL_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    overflow: 'visible',
  },
  detentsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: PILL_HEIGHT,
  },
  detentHitZone: {
    flex: 1,
    height: PILL_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detentDot: {
    width: DETENT_SIZE,
    height: DETENT_SIZE,
    borderRadius: DETENT_SIZE / 2,
  },
  thumb: {
    position: 'absolute',
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: THUMB_SIZE / 2,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOpacity: 0.22,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  thumbCore: {
    width: THUMB_CORE_SIZE,
    height: THUMB_CORE_SIZE,
    borderRadius: THUMB_CORE_SIZE / 2,
  },
});
