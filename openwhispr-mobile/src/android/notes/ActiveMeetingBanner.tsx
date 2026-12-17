import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Keyboard, Pressable, View } from 'react-native';
import { router, useSegments } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { safeHaptics } from '@/android/shared/lib/utils';
import { useTheme } from '../ThemeProvider';
import { BAR_SCREENS } from '../tabBar';
import { useActiveMeetingStore, type ActiveMeetingBannerState } from '../activeMeetingStore';

function useReducedMotionPreference(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then((value) => {
        if (active) setReduced(Boolean(value));
      })
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (value) => {
      if (active) setReduced(Boolean(value));
    });
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);
  return reduced;
}

export function formatMeetingClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function navigateToActiveMeeting(): void {
  safeHaptics('light');
  router.navigate('/(tabs)/(notes)/meeting-record');
}

export function ActiveMeetingPill({ banner }: { banner: ActiveMeetingBannerState }) {
  const { useNotesT } = require('./strings') as typeof import('./strings');
  const t = useNotesT();
  const theme = useTheme();
  const reduceMotion = useReducedMotionPreference();
  const scale = useRef(new Animated.Value(1)).current;
  const dark = theme.scheme === 'dark';
  const amber = banner.status === 'reconnecting' || banner.status === 'connecting';
  const dotColor =
    banner.status === 'error'
      ? theme.tokens.tertiary
      : amber
        ? dark
          ? theme.tokens.warning
          : '#F59E0B'
        : theme.tokens.errorVivid;

  const titleText = banner.title?.trim() || t('meetingInProgress');
  const timeText = formatMeetingClock(banner.elapsedSeconds);

  const animatePress = (toValue: number, duration: number) => {
    if (reduceMotion) return;
    Animated.timing(scale, {
      toValue,
      duration,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    }).start();
  };

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <Pressable
        testID="active-meeting-pill"
        cssInterop={false}
        accessibilityRole="button"
        accessibilityLabel={`${titleText}, ${timeText}, ${t('returnToMeeting')}`}
        onPressIn={() => animatePress(0.97, 110)}
        onPressOut={() => animatePress(1, 140)}
        onPress={navigateToActiveMeeting}
        style={({ pressed }) => [
          theme.raised,
          pressed && theme.raisedPressed,
          {
            minHeight: 48,
            paddingHorizontal: 14,
            borderRadius: 999,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
          },
        ]}
      >
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: dotColor,
          }}
        />
        <Text
          style={{
            fontSize: 14,
            lineHeight: 18,
            fontWeight: '600',
            color: theme.tokens.ink,
            fontVariant: ['tabular-nums'],
          }}
        >
          {timeText}
        </Text>
        <Text
          style={{
            fontSize: 14,
            lineHeight: 18,
            color: theme.tokens.tertiary,
          }}
        >
          ·
        </Text>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 14,
            lineHeight: 18,
            fontWeight: '500',
            color: theme.tokens.secondary,
          }}
        >
          {titleText}
        </Text>
        <Text
          style={{
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '600',
            color: theme.tokens.accent,
          }}
        >
          {`${t('returnToMeeting')} ›`}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

/**
 * Docked right above the 4 bottom tabs inside `AndroidTabBar` when a meeting is active, so every
 * tab screen's scroll list and floating action button (`+ New`, `+ Add word`) sit above it cleanly.
 */
export function ActiveMeetingDockedRow({
  backgroundColor,
  borderTopColor,
  paddingLeft = 0,
  paddingRight = 0,
}: {
  backgroundColor?: string;
  borderTopColor?: string;
  paddingLeft?: number;
  paddingRight?: number;
}) {
  const banner = useActiveMeetingStore((state) => state.banner);
  if (!banner) return null;
  return (
    <View
      style={{
        backgroundColor,
        borderTopWidth: borderTopColor ? 0.5 : 0,
        borderTopColor,
        paddingLeft: paddingLeft + 16,
        paddingRight: paddingRight + 16,
        paddingTop: 8,
        paddingBottom: 4,
      }}
    >
      <ActiveMeetingPill banner={banner} />
    </View>
  );
}

function isTabBarRoute(segments: string[]): boolean {
  if (segments[0] !== '(tabs)') return false;
  const tab = segments[1];
  if (!tab) return true;
  if (tab === '(notes)') {
    const child = segments[2] ?? 'index';
    return BAR_SCREENS.has(child);
  }
  return segments[2] === undefined || segments[2] === 'index';
}

function ActiveMeetingFloatingBarInner({ banner }: { banner: ActiveMeetingBannerState }) {
  const segments = useSegments() as string[];
  const insets = useSafeAreaInsets();
  const [keyboardShown, setKeyboardShown] = useState(false);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardShown(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardShown(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  if (keyboardShown) return null;
  const onMeetingScreen =
    segments[0] === '(tabs)' && segments[1] === '(notes)' && segments[2] === 'meeting-record';
  if (onMeetingScreen || isTabBarRoute(segments)) return null;

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        left: insets.left + 16,
        right: insets.right + 16,
        bottom: insets.bottom + 12,
      }}
    >
      <ActiveMeetingPill banner={banner} />
    </View>
  );
}

/**
 * Shown on non-tab-bar routes (e.g. viewing another Note or Account settings) while a meeting is
 * recording in the background; hidden on `meeting-record` itself and while the keyboard is open.
 */
export function ActiveMeetingFloatingBar() {
  const banner = useActiveMeetingStore((state) => state.banner);
  if (!banner) return null;
  return <ActiveMeetingFloatingBarInner banner={banner} />;
}
