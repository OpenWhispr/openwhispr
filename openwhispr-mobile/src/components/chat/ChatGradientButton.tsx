import { useEffect, useRef } from 'react';
import { Animated, Easing, Pressable, StyleSheet } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { BRAND_GRADIENT } from '@/config/colors';
import { getChatColorsForScheme, useThemePalette } from '@/hooks/useThemePalette';
import { usePressScale, useReducedMotionFlag } from '@/hooks/useMotion';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export const COMPOSER_BUTTON_SIZE = 38;
export const COMPOSER_BUTTON_RADIUS = COMPOSER_BUTTON_SIZE / 2;
const RING_WIDTH = 3;

interface ChatGradientButtonProps {
  label: string;
  disabled: boolean;
  onPress: () => void;
  /** Rings the button while it's live, e.g. the mic while it listens. */
  active?: boolean;
  children: React.ReactNode;
}

export function ChatGradientButton({
  label,
  disabled,
  onPress,
  active = false,
  children,
}: ChatGradientButtonProps): React.JSX.Element {
  const { scheme } = useThemePalette();
  const chatColors = getChatColorsForScheme(scheme);
  const reducedMotion = useReducedMotionFlag();
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({
    pressedScale: 0.92,
    disabled,
  });
  const ringPulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!active || reducedMotion) {
      ringPulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(ringPulse, {
          toValue: 1,
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(ringPulse, {
          toValue: 0,
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, reducedMotion, ringPulse]);

  const ringScale = ringPulse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.14],
  });
  const ringOpacity = ringPulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.95, 0.35],
  });

  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      hitSlop={2}
      style={[scaleStyle, disabled && styles.disabled]}
    >
      {/* Drawn outside the button, so the ring doesn't move it. */}
      {active ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.ring,
            {
              borderColor: chatColors.listeningRing,
              opacity: reducedMotion ? 1 : ringOpacity,
              transform: [{ scale: reducedMotion ? 1 : ringScale }],
            },
          ]}
        />
      ) : null}
      <LinearGradient
        colors={BRAND_GRADIENT}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={styles.fill}
      >
        {children}
      </LinearGradient>
    </AnimatedPressable>
  );
}

const styles = StyleSheet.create({
  disabled: { opacity: 0.4 },
  fill: {
    width: COMPOSER_BUTTON_SIZE,
    height: COMPOSER_BUTTON_SIZE,
    borderRadius: COMPOSER_BUTTON_RADIUS,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ring: {
    position: 'absolute',
    top: -RING_WIDTH,
    right: -RING_WIDTH,
    bottom: -RING_WIDTH,
    left: -RING_WIDTH,
    borderRadius: COMPOSER_BUTTON_RADIUS + RING_WIDTH,
    borderCurve: 'continuous',
    borderWidth: RING_WIDTH,
  },
});
