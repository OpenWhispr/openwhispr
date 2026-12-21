import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, AppState, Pressable, StyleSheet, View } from 'react-native';
import { Glass } from './Glass';
import { SystemIcon } from './SystemIcon';
import { AccountAvatarButton } from './AccountAvatarButton';
import { Text } from './Text';
import { LIGHT_TOKENS } from '@/config/themeTokens.generated';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_INDICATOR, usePressScale, useReducedMotionFlag } from '@/hooks/useMotion';
import { safeHaptics } from '@/lib/utils';
import { LiveActivity } from '../../../modules/live-activity/src';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const TOGGLE_WIDTH = 62;
const TOGGLE_HEIGHT = 30;
const TOGGLE_INSET = 3;
const KNOB_SIZE = 24;
const KNOB_TRAVEL = TOGGLE_WIDTH - TOGGLE_INSET * 2 - KNOB_SIZE;

type DictationModeControlProps = {
  onModeChange?: (enabled: boolean) => void;
};

/**
 * Cloud-toggle style power control for Dictation mode with a spring-sliding knob.
 */
function DictationPowerToggle({
  value,
  onToggle,
}: {
  value: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { palette } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const knobX = useRef(new Animated.Value(value ? KNOB_TRAVEL : 0)).current;
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({ pressedScale: 0.94 });

  useEffect(() => {
    const toValue = value ? KNOB_TRAVEL : 0;
    if (reducedMotion) {
      knobX.setValue(toValue);
      return;
    }
    Animated.spring(knobX, {
      toValue,
      ...SPRING_INDICATOR,
    }).start();
  }, [knobX, reducedMotion, value]);

  return (
    <AnimatedPressable
      onPress={() => {
        safeHaptics('selection');
        onToggle(!value);
      }}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel="Dictation mode"
      className="flex-row items-center rounded-full"
      style={[
        styles.powerToggle,
        scaleStyle,
        { backgroundColor: value ? palette.brandSolid : palette.surfaceTertiary },
      ]}
    >
      {value ? (
        <Text numberOfLines={1} style={styles.onLabel} className="text-xs font-bold text-white">
          On
        </Text>
      ) : (
        <Text
          numberOfLines={1}
          style={styles.offLabel}
          className="text-xs font-bold text-secondaryLabel"
        >
          Off
        </Text>
      )}
      <Animated.View
        style={[
          styles.powerKnob,
          {
            backgroundColor: palette.textOnSolid,
            transform: [{ translateX: knobX }],
          },
        ]}
      >
        <SystemIcon
          name="power"
          mdName="Power"
          size={15}
          color={value ? 'brand' : LIGHT_TOKENS.textSecondary}
        />
      </Animated.View>
    </AnimatedPressable>
  );
}

/**
 * Glass capsule pairing the Dictation-mode toggle with the account avatar.
 * Re-syncs on foreground because the Live Activity power button can flip the flag
 * natively while the app is backgrounded.
 */
export function DictationModeControl({ onModeChange }: DictationModeControlProps) {
  const [enabled, setEnabled] = useState(() => LiveActivity.isDictationModeEnabled());

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') setEnabled(LiveActivity.isDictationModeEnabled());
    });
    return () => sub.remove();
  }, []);

  const handleToggle = useCallback(
    (next: boolean) => {
      LiveActivity.setDictationMode(next);
      setEnabled(next);
      onModeChange?.(next);
    },
    [onModeChange],
  );

  return (
    <Glass style={styles.pill}>
      <View style={styles.row}>
        <DictationPowerToggle value={enabled} onToggle={handleToggle} />
        <AccountAvatarButton />
      </View>
    </Glass>
  );
}

const styles = StyleSheet.create({
  pill: { borderRadius: 999, overflow: 'hidden' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  powerToggle: {
    width: TOGGLE_WIDTH,
    height: TOGGLE_HEIGHT,
    borderRadius: TOGGLE_HEIGHT / 2,
    flexShrink: 0,
    paddingHorizontal: TOGGLE_INSET,
    boxShadow: '0px 1px 3px rgba(0,0,0,0.18)',
  },
  onLabel: {
    position: 'absolute',
    left: 11,
  },
  offLabel: {
    position: 'absolute',
    right: 10,
  },
  powerKnob: {
    width: KNOB_SIZE,
    height: KNOB_SIZE,
    borderRadius: KNOB_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
