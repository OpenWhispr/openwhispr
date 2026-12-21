import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { useThemePalette } from '@/hooks/useThemePalette';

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

/**
 * Single desktop-aligned segmented control used across NoteEditor, MeetingTabs,
 * TranscriptModal, and Preferences. Uses plain StyleSheet for the active tab pill
 * so NativeWind never upgrades className-based shadows on tab switch.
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
  const trackBg = isDark ? palette.surfaceTertiary : 'rgba(0, 0, 0, 0.055)';
  const activeBg = isDark ? '#363636' : palette.surfacePrimary;
  const paddingY = size === 'sm' ? 'py-1.5' : 'py-2';
  const fontSize = size === 'sm' ? 'text-[13px]' : 'text-[14px]';

  return (
    <View
      className={`flex-row gap-1 rounded-[12px] p-[3px] ${className ?? ''}`}
      style={{ backgroundColor: trackBg, borderCurve: 'continuous' }}
    >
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
            style={[
              styles.tab,
              isActive && {
                backgroundColor: activeBg,
                ...(isDark ? styles.activeDark : styles.activeLight),
              },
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
  tab: {
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  activeLight: {
    boxShadow: '0px 1px 3px rgba(0, 0, 0, 0.08)',
  },
  activeDark: {
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
});
