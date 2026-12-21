import React, { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Text } from '@/components/ui/Text';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_INDICATOR, useReducedMotionFlag } from '@/hooks/useMotion';

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: string;
  testID?: string;
  liveDot?: boolean;
  dotColor?: 'red' | 'amber';
  dotTestID?: string;
}

interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'default' | 'sm';
  itemAccessibilityRole?: 'button' | 'tab';
  className?: string;
}

const TRACK_PADDING = 3;
const TRACK_GAP = 4;

/**
 * Single desktop-aligned segmented control used across NoteEditor, MeetingTabs,
 * TranscriptModal, and Preferences. Slides its active pill smoothly on the UI
 * thread once measured, falling back to static active styling before layout.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'default',
  itemAccessibilityRole = 'button',
  className,
}: SegmentedControlProps<T>): React.JSX.Element {
  const { palette, isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const [trackWidth, setTrackWidth] = useState(0);
  const translateX = useRef(new Animated.Value(0)).current;
  const hasSnappedInitial = useRef(false);

  const activeIndex = options.findIndex((option) => option.value === value);
  const count = Math.max(1, options.length);
  const innerWidth = Math.max(0, trackWidth - TRACK_PADDING * 2);
  const segmentWidth = innerWidth > 0 ? (innerWidth - TRACK_GAP * (count - 1)) / count : 0;
  const canSlide = segmentWidth > 0 && activeIndex >= 0;
  const targetX = Math.max(0, activeIndex) * (segmentWidth + TRACK_GAP);

  useEffect(() => {
    if (!canSlide) return;
    if (!hasSnappedInitial.current || reducedMotion) {
      hasSnappedInitial.current = true;
      translateX.setValue(targetX);
      return;
    }
    Animated.spring(translateX, {
      toValue: targetX,
      ...SPRING_INDICATOR,
    }).start();
  }, [canSlide, reducedMotion, targetX, translateX]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && nextWidth !== trackWidth) {
      setTrackWidth(nextWidth);
    }
  };

  const trackBg = isDark ? palette.surfaceTertiary : 'rgba(0, 0, 0, 0.055)';
  const activeBg = isDark ? '#363636' : palette.surfacePrimary;
  const paddingY = size === 'sm' ? 'py-1.5' : 'py-2';
  const fontSize = size === 'sm' ? 'text-[13px]' : 'text-[14px]';

  return (
    <View
      onLayout={handleLayout}
      className={`relative flex-row gap-1 rounded-[12px] p-[3px] ${className ?? ''}`}
      style={{ backgroundColor: trackBg, borderCurve: 'continuous' }}
    >
      {canSlide ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.indicator,
            {
              width: segmentWidth,
              backgroundColor: activeBg,
              transform: [{ translateX }],
            },
            isDark ? styles.activeDark : styles.activeLight,
          ]}
        />
      ) : null}
      {options.map((option) => {
        const isActive = option.value === value;
        return (
          <Pressable
            key={option.value}
            testID={option.testID}
            accessibilityRole={itemAccessibilityRole}
            accessibilityState={{ selected: isActive }}
            onPress={() => onChange(option.value)}
            className={`flex-1 flex-row items-center justify-center gap-1.5 rounded-[8px] px-2.5 ${paddingY}`}
            style={({ pressed }) => [
              styles.tab,
              !canSlide &&
                isActive && {
                  backgroundColor: activeBg,
                  ...(isDark ? styles.activeDark : styles.activeLight),
                },
              !isActive && pressed && styles.pressedInactive,
            ]}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
              className={`shrink ${fontSize} ${
                isActive ? 'font-semibold text-label' : 'font-medium text-secondaryLabel'
              }`}
            >
              {option.label}
            </Text>
            {option.liveDot ? (
              <View
                testID={option.dotTestID}
                className={`h-1.5 w-1.5 rounded-full ${
                  option.dotColor === 'amber' ? 'bg-amber-solid' : 'bg-red-solid'
                }`}
              />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  indicator: {
    position: 'absolute',
    top: TRACK_PADDING,
    bottom: TRACK_PADDING,
    left: TRACK_PADDING,
    borderRadius: 8,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  tab: {
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  pressedInactive: {
    opacity: 0.65,
  },
  activeLight: {
    boxShadow: '0px 1px 3px rgba(0, 0, 0, 0.08)',
  },
  activeDark: {
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
});
