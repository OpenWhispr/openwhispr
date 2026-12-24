import { useEffect, useMemo, useRef, type ReactElement } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { BRAND } from '@/config/colors';
import { useReducedMotionFlag } from '@/hooks/useMotion';

const CONFETTI_PARTICLES = [
  { dx: -92, dy: -66, rotate: '-35deg', color: '#34C759', w: 9, h: 5 },
  { dx: -68, dy: -88, rotate: '25deg', color: BRAND, w: 8, h: 8 },
  { dx: -34, dy: -94, rotate: '-20deg', color: '#FF9F0A', w: 10, h: 5 },
  { dx: 12, dy: -96, rotate: '40deg', color: '#FF375F', w: 7, h: 7 },
  { dx: 48, dy: -84, rotate: '-45deg', color: '#30D158', w: 9, h: 5 },
  { dx: 82, dy: -62, rotate: '30deg', color: '#64D2FF', w: 8, h: 5 },
  { dx: -102, dy: -22, rotate: '55deg', color: '#BF5AF2', w: 8, h: 5 },
  { dx: 98, dy: -18, rotate: '-50deg', color: '#FFD60A', w: 9, h: 5 },
  { dx: -84, dy: 24, rotate: '-18deg', color: '#64D2FF', w: 7, h: 7 },
  { dx: 86, dy: 28, rotate: '28deg', color: '#FF375F', w: 9, h: 5 },
  { dx: -48, dy: -52, rotate: '65deg', color: '#FFD60A', w: 6, h: 6 },
  { dx: 54, dy: -46, rotate: '-60deg', color: '#BF5AF2', w: 6, h: 6 },
] as const;

interface OnboardingConfirmedViewProps {
  title: string;
  subtitle?: string;
}

/**
 * Shared celebratory confirmation beat (spring checkmark + lightweight burst)
 * used across device setup steps before auto-advancing to the next step.
 */
export function OnboardingConfirmedView({
  title,
  subtitle,
}: OnboardingConfirmedViewProps): ReactElement {
  const reducedMotion = useReducedMotionFlag();
  const checkScale = useRef(new Animated.Value(reducedMotion ? 1 : 0.4)).current;
  const burst = useRef(new Animated.Value(reducedMotion ? 1 : 0)).current;

  useEffect(() => {
    if (reducedMotion) {
      checkScale.setValue(1);
      burst.setValue(1);
      return;
    }
    const animation = Animated.parallel([
      Animated.spring(checkScale, {
        toValue: 1,
        tension: 280,
        friction: 16,
        useNativeDriver: true,
      }),
      Animated.timing(burst, {
        toValue: 1,
        duration: 720,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    ]);
    animation.start();
    return () => animation.stop();
  }, [burst, checkScale, reducedMotion]);

  const particleStyles = useMemo(
    () =>
      CONFETTI_PARTICLES.map((p) => [
        styles.particle,
        {
          width: p.w,
          height: p.h,
          backgroundColor: p.color,
          opacity: burst.interpolate({
            inputRange: [0, 0.15, 0.75, 1],
            outputRange: [0, 1, 0.9, 0],
          }),
          transform: [
            {
              translateX: burst.interpolate({
                inputRange: [0, 1],
                outputRange: [0, p.dx],
              }),
            },
            {
              translateY: burst.interpolate({
                inputRange: [0, 1],
                outputRange: [0, p.dy],
              }),
            },
            { rotate: p.rotate },
            {
              scale: burst.interpolate({
                inputRange: [0, 0.3, 1],
                outputRange: [0.4, 1.15, 0.7],
              }),
            },
          ],
        },
      ]),
    [burst],
  );

  const checkAnimatedStyle = useMemo(() => ({ transform: [{ scale: checkScale }] }), [checkScale]);

  return (
    <View
      accessibilityLiveRegion="polite"
      className="min-h-[200px] w-full flex-1 items-center justify-center"
    >
      {!reducedMotion
        ? particleStyles.map((style, idx) => (
            <Animated.View key={idx} pointerEvents="none" style={style} />
          ))
        : null}

      <Animated.View
        style={checkAnimatedStyle}
        className="h-16 w-16 items-center justify-center rounded-full bg-systemGreen"
      >
        <SystemIcon name="checkmark" mdName="Check" size={32} color="white" />
      </Animated.View>
      <Text className="mt-3 text-[18px] font-semibold text-label">{title}</Text>
      {subtitle ? (
        <Text className="mt-0.5 text-center text-[14px] text-secondaryLabel">{subtitle}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  particle: {
    position: 'absolute',
    borderRadius: 2,
  },
});
