import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Pressable, ScrollView, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { readableColumn } from '@/components/ui/readableColumn';
import { DesktopIllustration } from '@/components/features/desktopLink/DesktopIllustration';
import { useAuthStore } from '@/store/useAuthStore';
import { handleAccountRequiredError, requiresRealAccount } from '@/lib/accountAccess';
import {
  DESKTOP_DOWNLOAD_URL,
  emailDesktopLink,
  type DesktopLinkResult,
} from '@/lib/desktopLinkApi';
import { safeHaptics } from '@/lib/utils';
import { usePopScale, usePressScale } from '@/hooks/useMotion';

type EmailState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'sent'; email: string | null }
  | { kind: 'error'; message: string };

const COPIED_MS = 2000;

const GENERIC_ERROR = "Couldn't send the email. Try again later.";

/** "in 20 minutes", from a 429's Retry-After; the limit is hourly, so an hour when unsaid. */
function retryWhen(seconds: number | null): string {
  if (typeof seconds !== 'number') return 'in an hour';
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 1) return 'in a minute';
  if (minutes < 55) return `in ${minutes} minutes`;
  return 'in about an hour';
}

/** What a refused email says, for every outcome but `sent`. */
function refusalMessage(result: Exclude<DesktopLinkResult, { status: 'sent' }>): string {
  switch (result.status) {
    case 'rate_limited':
      return `We've sent a few already. Check your inbox, or try again ${retryWhen(result.retryAfterSeconds)}.`;
    case 'session_expired':
      return 'Your session has expired. Sign in again to email the link.';
    case 'email_not_verified':
      return 'Verify your email address first, then try again.';
    case 'no_email':
      return "Your account doesn't have an email address. Copy the link instead.";
    case 'unreachable':
      return "Couldn't send the email. Check your connection and try again.";
  }
}

/**
 * Account → Get OpenWhispr on your computer: what the desktop app adds, and a way to get the link
 * to a computer — an email to the account's address, or the link copied.
 */
export default function DesktopScreen() {
  const insets = useSafeAreaInsets();
  const user = useAuthStore((state) => state.user);
  const canEmail = !requiresRealAccount(user) && Boolean(user?.email);
  const [emailState, setEmailState] = useState<EmailState>({ kind: 'idle' });
  const [copied, setCopied] = useState(false);
  const copyPopStyle = usePopScale(copied);
  // Set before the first await, so a second tap before the button re-renders disabled is dropped.
  const sendingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleEmail = useCallback(async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    safeHaptics('medium');
    setEmailState({ kind: 'sending' });
    try {
      const result = await emailDesktopLink();
      if (result.status === 'sent') {
        safeHaptics('success');
        setEmailState({ kind: 'sent', email: result.email ?? user?.email ?? null });
        return;
      }
      safeHaptics(result.status === 'unreachable' ? 'error' : 'warning');
      setEmailState({ kind: 'error', message: refusalMessage(result) });
    } catch (error) {
      if (handleAccountRequiredError(error, 'desktop link emails')) {
        setEmailState({ kind: 'idle' });
        return;
      }
      safeHaptics('error');
      setEmailState({ kind: 'error', message: GENERIC_ERROR });
    } finally {
      sendingRef.current = false;
    }
  }, [user?.email]);

  const handleCopy = useCallback(async () => {
    try {
      await Clipboard.setStringAsync(DESKTOP_DOWNLOAD_URL);
      safeHaptics('success');
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      safeHaptics('error');
    }
  }, []);

  const sending = emailState.kind === 'sending';
  const sent = emailState.kind === 'sent';
  const {
    scaleStyle: emailButtonScale,
    handlePressIn: handleEmailPressIn,
    handlePressOut: handleEmailPressOut,
  } = usePressScale({ pressedScale: 0.97, disabled: sending || sent });

  return (
    <View className="flex-1 bg-systemBackground">
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[readableColumn, { paddingHorizontal: 24, paddingTop: 12 }]}
      >
        <View className="gap-3">
          <Text className="text-center text-[30px] font-bold leading-9 tracking-tight text-label">
            OpenWhispr works even better on your computer
          </Text>
          <Text className="text-center text-[15px] leading-[22px] text-secondaryLabel">
            Dictate into any app with a hotkey, and get notes from your video calls automatically.
            Available for Mac, Windows and Linux.
          </Text>
          <View className="py-6">
            <DesktopIllustration />
          </View>
        </View>
      </ScrollView>

      {/* Outside the scroll view, so the buttons sit above the home indicator on every screen
          size instead of below the fold: a flex-grown scroll view with automatic insets is
          taller than the screen by the header's height. */}
      <View
        style={[readableColumn, { paddingHorizontal: 24, paddingBottom: insets.bottom + 8 }]}
        className="gap-1 pt-3"
      >
        {canEmail ? (
          <View className="gap-2">
            <Animated.View style={emailButtonScale}>
              <Pressable
                testID="desktop-email-button"
                accessibilityRole="button"
                accessibilityState={{ disabled: sending || sent, busy: sending }}
                disabled={sending || sent}
                onPress={handleEmail}
                onPressIn={handleEmailPressIn}
                onPressOut={handleEmailPressOut}
                style={{ borderCurve: 'continuous' }}
                className="relative h-[54px] flex-row items-center justify-center gap-2 overflow-hidden rounded-full bg-brand active:opacity-90"
              >
                <GradientGlassSurface />
                {sending ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : sent ? (
                  <>
                    <SystemIcon name="checkmark" mdName="Check" size={15} color="#FFFFFF" />
                    <Text className="text-[16px] font-semibold text-white">Email sent</Text>
                  </>
                ) : (
                  <Text className="text-[16px] font-semibold text-white">Email me the link</Text>
                )}
              </Pressable>
            </Animated.View>
            <Text
              testID="desktop-email-note"
              className={`text-center text-[12px] ${emailState.kind === 'error' ? 'text-systemRed' : 'text-secondaryLabel'}`}
            >
              {emailState.kind === 'error'
                ? emailState.message
                : sent
                  ? emailState.email
                    ? `Sent to ${emailState.email}. Open it on your computer.`
                    : 'Sent. Open it on your computer.'
                  : `We'll send it to ${user?.email}`}
            </Text>
          </View>
        ) : null}
        <Pressable
          testID="desktop-copy-button"
          accessibilityRole="button"
          onPress={handleCopy}
          hitSlop={6}
          className="h-11 flex-row items-center justify-center gap-1.5 active:opacity-60"
        >
          {copied ? (
            <Animated.View style={copyPopStyle}>
              <SystemIcon name="checkmark" mdName="Check" size={14} color="link" />
            </Animated.View>
          ) : null}
          <Text className="text-[16px] font-semibold text-link">
            {copied ? 'Link copied' : 'Copy download link'}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
