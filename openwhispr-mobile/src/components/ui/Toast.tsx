import React, { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, StyleSheet } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_GENTLE, useReducedMotionFlag } from '@/hooks/useMotion';

export type ToastType = 'success' | 'error' | 'info';

interface ToastProps {
  message: string;
  visible: boolean;
  type?: ToastType;
  topOffset?: number;
  // Changes on every show, so a repeated identical message still re-announces and replays.
  showId?: number;
}

export function Toast({ message, visible, type = 'info', topOffset = 24, showId }: ToastProps) {
  const { palette, isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const opacity = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(-16)).current;
  const scale = useRef(new Animated.Value(0.95)).current;

  // The toast ignores touches, so VoiceOver would never reach it on its own.
  useEffect(() => {
    if (visible && message) AccessibilityInfo.announceForAccessibility(message);
  }, [visible, message, showId]);

  useEffect(() => {
    if (visible) {
      if (reducedMotion) {
        opacity.setValue(1);
        translateY.setValue(0);
        scale.setValue(1);
        return;
      }
      opacity.setValue(0);
      translateY.setValue(-16);
      scale.setValue(0.95);
      Animated.parallel([
        Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: true }),
        Animated.spring(translateY, { toValue: 0, ...SPRING_GENTLE }),
        Animated.spring(scale, { toValue: 1, ...SPRING_GENTLE }),
      ]).start();
    } else {
      if (reducedMotion) {
        opacity.setValue(0);
        translateY.setValue(-10);
        scale.setValue(0.96);
        return;
      }
      Animated.parallel([
        Animated.timing(opacity, { toValue: 0, duration: 150, useNativeDriver: true }),
        Animated.timing(translateY, { toValue: -10, duration: 150, useNativeDriver: true }),
        Animated.timing(scale, { toValue: 0.96, duration: 150, useNativeDriver: true }),
      ]).start();
    }
  }, [visible, showId, opacity, translateY, scale, reducedMotion]);

  const icon =
    type === 'success'
      ? 'checkmark.circle.fill'
      : type === 'error'
        ? 'xmark.circle.fill'
        : 'info.circle.fill';
  const mdIcon: LucideIconName =
    type === 'success' ? 'CheckCircle2' : type === 'error' ? 'XCircle' : 'Info';
  const iconColor = type === 'success' ? 'greenSolid' : type === 'error' ? 'redSolid' : 'brand';

  return (
    <Animated.View
      style={[
        styles.container,
        {
          top: topOffset,
          opacity,
          transform: [{ translateY }, { scale }],
          backgroundColor: palette.surfacePrimary,
          borderColor: palette.borderDefault,
          ...(isDark ? styles.darkShadow : styles.lightShadow),
        },
      ]}
      pointerEvents="none"
    >
      <SystemIcon name={icon} mdName={mdIcon} size={16} color={iconColor} />
      <Text style={[styles.text, { color: palette.textPrimary }]}>{message}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '92%',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
    borderCurve: 'continuous',
    borderWidth: 1,
    gap: 8,
    zIndex: 999,
  },
  lightShadow: {
    boxShadow: '0px 6px 20px rgba(0, 0, 0, 0.10)',
  },
  darkShadow: {
    boxShadow: '0px 8px 24px rgba(0, 0, 0, 0.45)',
  },
  text: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '500',
  },
});
