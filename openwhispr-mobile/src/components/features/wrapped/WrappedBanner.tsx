import { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, StyleSheet, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Path } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { safeHaptics } from '@/lib/utils';
import { useWrappedReducedMotion } from './wrappedSlides';

interface WrappedBannerProps {
  onOpen: () => void;
  onDismiss: () => void;
  paused?: boolean;
}

const DISMISS_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 };

export function WrappedBrandTile({ size = 40 }: { size?: number }) {
  const iconSize = Math.round(size * 0.56);
  const sizeStyle = useMemo(
    () => ({
      width: size,
      height: size,
      borderRadius: Math.round(size * 0.28),
    }),
    [size],
  );
  return (
    <LinearGradient
      colors={['#5588F0', '#2056DF']}
      start={{ x: 0.5, y: 0 }}
      end={{ x: 0.5, y: 1 }}
      style={[styles.brandTile, sizeStyle]}
    >
      <Svg width={iconSize} height={iconSize} viewBox="0 0 1024 1024">
        <Circle cx={512} cy={512} r={314} fill="none" stroke="#FFFFFF" strokeWidth={80} />
        <Path d="M512 383V641" stroke="#FFFFFF" strokeWidth={80} strokeLinecap="round" />
        <Path d="M627 457V568" stroke="#FFFFFF" strokeWidth={80} strokeLinecap="round" />
        <Path d="M397 457V568" stroke="#FFFFFF" strokeWidth={80} strokeLinecap="round" />
      </Svg>
    </LinearGradient>
  );
}

export function WrappedBanner({ onOpen, onDismiss, paused = false }: WrappedBannerProps) {
  const reducedMotion = useWrappedReducedMotion();
  const spin = useRef(new Animated.Value(0)).current;
  const float = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (reducedMotion || paused) {
      spin.setValue(0);
      float.setValue(0);
      return;
    }
    const spinLoop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 20000,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const floatLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(float, {
          toValue: 1,
          duration: 2200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(float, {
          toValue: 0,
          duration: 2200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    spinLoop.start();
    floatLoop.start();
    return () => {
      spinLoop.stop();
      floatLoop.stop();
    };
  }, [float, paused, reducedMotion, spin]);

  const starburstStyle = useMemo(
    () => ({
      transform: [
        {
          rotate: spin.interpolate({
            inputRange: [0, 1],
            outputRange: ['0deg', '360deg'],
          }),
        },
      ],
    }),
    [spin],
  );

  const floatStyle = useMemo(
    () => ({
      transform: [
        {
          translateY: float.interpolate({
            inputRange: [0, 1],
            outputRange: [0, -4],
          }),
        },
      ],
    }),
    [float],
  );

  return (
    <View style={styles.shadowWrapper} className="mx-4 mt-3" testID="wrapped-banner">
      <TouchableOpacity
        activeOpacity={0.9}
        onPress={() => {
          safeHaptics('selection');
          onOpen();
        }}
        accessibilityRole="button"
        accessibilityLabel="2026 Wrapped. Your 2026 OpenWhispr Wrapped is ready. Unwrap 2026"
        testID="wrapped-banner-cta"
      >
        <LinearGradient
          colors={['#121318', '#1B2142', '#2056DF']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={styles.card}
        >
          <Animated.View pointerEvents="none" style={[styles.starburst, starburstStyle]}>
            <Svg width={68} height={68} viewBox="0 0 64 64">
              <Path
                d="M32 2L38 24L60 22L42 36L52 56L32 44L12 56L22 36L4 22L26 24L32 2Z"
                fill="#D8FF4E"
              />
            </Svg>
          </Animated.View>

          <View className="flex-row items-center gap-3 pr-10">
            <Animated.View style={floatStyle}>
              <WrappedBrandTile size={40} />
            </Animated.View>
            <View className="min-w-0 flex-1">
              <View style={styles.badge}>
                <View style={styles.badgeDot} />
                <Text style={styles.badgeText}>2026 WRAPPED</Text>
              </View>
              <Text style={styles.title} numberOfLines={2}>
                Your 2026 OpenWhispr Wrapped is ready
              </Text>
            </View>
          </View>

          <View style={styles.ctaButton}>
            <Text style={styles.ctaText}>Unwrap 2026</Text>
            <SystemIcon name="arrow.right" mdName="ArrowRight" size={14} color="#111115" />
          </View>
        </LinearGradient>
      </TouchableOpacity>

      <TouchableOpacity
        activeOpacity={0.7}
        onPress={() => {
          safeHaptics('light');
          onDismiss();
        }}
        accessibilityRole="button"
        accessibilityLabel="Dismiss 2026 Wrapped banner"
        testID="wrapped-banner-dismiss"
        hitSlop={DISMISS_HIT_SLOP}
        style={styles.dismissButton}
      >
        <SystemIcon name="xmark" mdName="X" size={13} color="#FFFFFF" />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  shadowWrapper: {
    borderRadius: 18,
    backgroundColor: '#121318',
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 4,
  },
  card: {
    borderRadius: 18,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    paddingHorizontal: 14,
    paddingVertical: 13,
    overflow: 'hidden',
  },
  brandTile: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
  },
  starburst: {
    position: 'absolute',
    right: -12,
    top: -12,
    opacity: 0.22,
  },
  dismissButton: {
    position: 'absolute',
    top: 10,
    right: 10,
    zIndex: 20,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(216, 255, 78, 0.16)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    marginBottom: 4,
  },
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#D8FF4E',
  },
  badgeText: {
    color: '#D8FF4E',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  title: {
    color: '#FFFFFF',
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  ctaButton: {
    marginTop: 11,
    height: 36,
    borderRadius: 999,
    backgroundColor: '#D8FF4E',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  ctaText: {
    color: '#111115',
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: -0.1,
  },
});
