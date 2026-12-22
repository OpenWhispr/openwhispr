import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Animated as RNAnimated,
  Easing as RNEasing,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  useColorScheme,
  View,
  type ImageSourcePropType,
  type TextInputInstance,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { KeyboardDetectedToast } from '@/components/onboarding/KeyboardDetectedToast';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useKeyboardHeartbeat } from '@/hooks/useKeyboardHeartbeat';
import { useOnboardingPracticeMode } from '@/hooks/useOnboardingPracticeMode';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { BRAND, iosColor } from '@/config/colors';
import { AppFont } from '@/lib/fonts';
import { OnboardingError, describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { hasRealAccountHistory } from '@/sync/syncIdentity';
import { addKeyboardStatusChangedListener } from '../../../../modules/app-group-storage/src';
import { KeyboardSwitchHelpSheet } from './KeyboardSwitchHelpSheet';

// Worklet-safe color literals — `interpolateColor` runs on the UI thread.
const HIGHLIGHT_BG = '#007AFF';
const HIGHLIGHT_TEXT = '#FFFFFF';
const UNHIGHLIGHTED_TEXT_LIGHT = '#000000';
const UNHIGHLIGHTED_TEXT_DARK = '#FFFFFF';
const TRANSPARENT = 'rgba(0,0,0,0)';
const ROW_HEIGHT = 42;
const SWITCH_CONFIRM_MS = 850;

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

const SAMPLE_EMAIL =
  'Hey Tim, excited to chat. Are you free next Friday at 3pm… actually, 4pm? Thanks!';
const EXAMPLE_EMAIL = 'Hey Tim,\n\nExcited to chat. Are you free next Friday at 4pm?\n\nThanks!';

const GMAIL_ICON = require('../../../../assets/onboarding/app-icons/gmail.png');
const MAIL_ICON = require('../../../../assets/onboarding/app-icons/mail.png');
const OUTLOOK_ICON = require('../../../../assets/onboarding/app-icons/outlook.png');

type StepPhase = 'switch' | 'dictate';

export function KeyboardSwitchStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('keyboard-switch');
  const returningUser = useOnboardingStore((s) => s.returningUser);
  const skipKeyboardSetup = useOnboardingStore((s) => s.skipKeyboardSetup);
  const [phase, setPhase] = useState<StepPhase>('switch');

  if (phase === 'dictate') {
    return (
      <InPlaceDictationView
        progress={progress}
        onBack={() => setPhase('switch')}
        onContinue={goNext}
      />
    );
  }

  return (
    <SwitchPhaseView
      progress={progress}
      returningUser={returningUser}
      onBack={goBack}
      onConfirmed={() => setPhase('dictate')}
      onReturningComplete={goNext}
      onSkip={() => skipKeyboardSetup('keyboard-switch')}
    />
  );
}

/**
 * Isolated child view for State 4A so `useKeyboardHeartbeat` stops polling as soon as
 * State 4B mounts and cleanly resets its baseline + toast if the user presses Back from 4B.
 */
function SwitchPhaseView({
  progress,
  returningUser,
  onBack,
  onConfirmed,
  onReturningComplete,
  onSkip,
}: {
  progress: ReturnType<typeof useOnboardingStep>['progress'];
  returningUser: boolean;
  onBack: () => Promise<void>;
  onConfirmed: () => void;
  onReturningComplete: () => Promise<void>;
  onSkip: () => Promise<void>;
}): ReactElement {
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const [helpVisible, setHelpVisible] = useState(false);
  const switchInputRef = useRef<TextInputInstance>(null);
  const skippingRef = useRef(false);

  const handleSwitchConfirmed = useCallback((): void => {
    if (returningUser) {
      setAdvanceError(null);
      onReturningComplete().catch((error: unknown) => {
        setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
      });
      return;
    }
    onConfirmed();
  }, [onConfirmed, onReturningComplete, returningUser]);

  const detected = useKeyboardHeartbeat(handleSwitchConfirmed, SWITCH_CONFIRM_MS);

  useEffect(() => {
    const focusTimer = setTimeout(() => switchInputRef.current?.focus(), 120);
    return () => clearTimeout(focusTimer);
  }, []);

  const openHelp = (): void => {
    Keyboard.dismiss();
    setHelpVisible(true);
  };
  const closeHelp = (): void => setHelpVisible(false);

  const handleSkip = useCallback(async (): Promise<void> => {
    skippingRef.current = true;
    Keyboard.dismiss();
    try {
      await onSkip();
    } catch (error) {
      skippingRef.current = false;
      throw error;
    }
  }, [onSkip]);

  const handlePrimaryCta = useCallback(async (): Promise<void> => {
    setAdvanceError(null);
    if (returningUser) {
      await onReturningComplete();
      return;
    }
    onConfirmed();
  }, [onConfirmed, onReturningComplete, returningUser]);

  return (
    <>
      <OnboardingShell
        progress={progress}
        onBack={onBack}
        onHelp={openHelp}
        onSkip={handleSkip}
        title="Switch to OpenWhispr."
        titleAccent="OpenWhispr"
        subtitle="Press and hold the globe key in the bottom-left corner of your keyboard, then select OpenWhispr."
        ctaLabel={advanceError ? 'Retry' : 'I switched'}
        onCta={handlePrimaryCta}
      >
        {advanceError ? (
          <Text accessibilityRole="alert" className="text-systemRed">
            {advanceError}
          </Text>
        ) : null}
        <View className="flex-1 items-center justify-start pt-2">
          {detected ? <SwitchCelebrationView /> : <AnimatedKeyboardSwitchPreview />}
        </View>

        {/* Invisible focusable target — pulls up the system keyboard so the
            user can long-press the globe key. We don't care about typed text. */}
        <TextInput
          ref={switchInputRef}
          autoCorrect={false}
          autoComplete="off"
          spellCheck={false}
          caretHidden
          style={{ position: 'absolute', height: 1, width: 1, opacity: 0 }}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        />
      </OnboardingShell>

      <KeyboardSwitchHelpSheet
        visible={helpVisible}
        onClose={closeHelp}
        onDismissed={() => {
          if (!skippingRef.current) switchInputRef.current?.focus();
        }}
        onSkip={handleSkip}
      />
      {detected ? <KeyboardDetectedToast message="OpenWhispr keyboard is active" /> : null}
    </>
  );
}

/**
 * Brief inline checkmark + lightweight confetti burst displayed above the active
 * keyboard when OpenWhispr is detected, before gliding into in-place dictation.
 */
function SwitchCelebrationView(): ReactElement {
  const reducedMotion = useReducedMotion();
  const checkScale = useRef(new RNAnimated.Value(reducedMotion ? 1 : 0.4)).current;
  const burst = useRef(new RNAnimated.Value(reducedMotion ? 1 : 0)).current;

  useEffect(() => {
    if (reducedMotion) return;
    RNAnimated.parallel([
      RNAnimated.spring(checkScale, {
        toValue: 1,
        tension: 280,
        friction: 16,
        useNativeDriver: true,
      }),
      RNAnimated.timing(burst, {
        toValue: 1,
        duration: 720,
        easing: RNEasing.out(RNEasing.cubic),
        useNativeDriver: true,
      }),
    ]).start();
  }, [burst, checkScale, reducedMotion]);

  return (
    <View className="h-[200px] w-full items-center justify-center">
      {!reducedMotion
        ? CONFETTI_PARTICLES.map((p, idx) => (
            <RNAnimated.View
              key={idx}
              pointerEvents="none"
              style={{
                position: 'absolute',
                width: p.w,
                height: p.h,
                borderRadius: 2,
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
              }}
            />
          ))
        : null}

      <RNAnimated.View
        style={{ transform: [{ scale: checkScale }] }}
        className="h-16 w-16 items-center justify-center rounded-full bg-systemGreen"
      >
        <SystemIcon name="checkmark" mdName="Check" size={32} color="white" />
      </RNAnimated.View>
      <Text className="mt-3 text-[18px] font-semibold text-label">Ready</Text>
      <Text className="mt-0.5 text-[14px] text-secondaryLabel">
        Switch to OpenWhispr in any app
      </Text>
    </View>
  );
}

function InPlaceDictationView({
  progress,
  onBack,
  onContinue,
}: {
  progress: ReturnType<typeof useOnboardingStep>['progress'];
  onBack: () => void;
  onContinue: () => Promise<void>;
}): ReactElement {
  const reducedMotion = useReducedMotion();
  const { localSelected } = useOnboardingPracticeMode();
  const user = useAuthStore((state) => state.user);
  const isGuest = useAuthStore((state) => state.isGuest);
  const ensureSession = useAuthStore((state) => state.ensureAnonymousSession);
  const [noHistory] = useState(() => !hasRealAccountHistory());
  const sessionPossible = !isGuest && noHistory;
  const isTranscribing = useHandoffStore((state) => state.isTranscribing);
  const input = useRef<TextInputInstance>(null);
  const dismissOnInsert = useRef(false);
  const celebratedRef = useRef(false);
  const readyCheckScale = useRef(new RNAnimated.Value(1)).current;
  const [value, setValue] = useState('');
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState<string | null>(null);
  const liveAvailable = !localSelected && !!user;
  const shownError = liveAvailable ? error : null;
  const canRetry = liveAvailable ? !!error : !localSelected && sessionPossible;
  const busy =
    status === 'recording' || status === 'transcribing' || status === 'cleaning' || isTranscribing;
  const hasDictated = Boolean(value.trim());

  // If an earlier anonymous session mint hadn't completed yet (e.g., transient network),
  // retry automatically on arrival so fresh users get live dictation instead of the static fallback.
  useEffect(() => {
    if (!localSelected && !user && sessionPossible) {
      void ensureSession();
    }
  }, [ensureSession, localSelected, sessionPossible, user]);

  // Reinforce focus after State 4A's hidden input unmounts so the keyboard stays open cleanly.
  useEffect(() => {
    if (!liveAvailable) return;
    const focusTimer = setTimeout(() => {
      if (!input.current?.isFocused()) input.current?.focus();
    }, 150);
    return () => clearTimeout(focusTimer);
  }, [liveAvailable]);

  // Celebratory checkmark pop + haptic the first time dictated words land.
  useEffect(() => {
    if (!hasDictated || celebratedRef.current) return;
    celebratedRef.current = true;
    safeHaptics('success');
    if (reducedMotion) return;
    readyCheckScale.setValue(0.65);
    RNAnimated.spring(readyCheckScale, {
      toValue: 1,
      tension: 320,
      friction: 16,
      useNativeDriver: true,
    }).start();
  }, [hasDictated, readyCheckScale, reducedMotion]);

  useEffect(() => {
    const subscription = addKeyboardStatusChangedListener((event) => {
      if (!event.status) return;
      setStatus(event.status);
      if (event.status === 'ready') dismissOnInsert.current = true;
      if (
        event.status === 'error' ||
        event.status === 'no_speech' ||
        event.status === 'setup_required'
      ) {
        setError(
          event.status === 'no_speech'
            ? 'No speech detected. Try again.'
            : event.error || 'Dictation could not finish. Try again.',
        );
        Keyboard.dismiss();
      } else if (event.status === 'recording') {
        setError(null);
      }
    });
    return () => subscription?.remove();
  }, []);

  const retry = useCallback(async (): Promise<void> => {
    await ensureSession();
    if (!useAuthStore.getState().user) {
      throw new OnboardingError('Still no connection. Check it and try again, or skip for now.');
    }
    celebratedRef.current = false;
    setError(null);
    setStatus('idle');
    setValue('');
    input.current?.focus();
  }, [ensureSession]);

  const note = localSelected
    ? 'Practice uses Cloud. Here’s an example instead.'
    : !user
      ? sessionPossible
        ? 'Cloud practice needs a connection. Here’s an example instead.'
        : 'Cloud practice needs an account. Here’s an example instead.'
      : status === 'recording'
        ? 'Listening…'
        : busy
          ? 'Transcribing…'
          : hasDictated
            ? 'Your email is ready'
            : 'Quick Cloud preview · You can switch to 100% on-device next.';

  return (
    <OnboardingShell
      progress={progress}
      onBack={busy ? undefined : onBack}
      onSkip={busy ? undefined : onContinue}
      title="Try dictating an email"
      titleAccent="email"
      subtitle="Tap the mic on your keyboard and read naturally — OpenWhispr formats it for you."
      ctaLabel="Continue"
      ctaDisabled={busy}
      onCta={onContinue}
      secondaryCtaLabel={canRetry ? 'Retry' : hasDictated ? 'Try again' : undefined}
      onSecondaryCta={
        canRetry
          ? retry
          : () => {
              celebratedRef.current = false;
              setValue('');
              setError(null);
              input.current?.focus();
            }
      }
    >
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerClassName="pb-4"
        >
          <View className="mb-3 flex-row items-center justify-between gap-2">
            <View className="flex-row items-center gap-1.5 rounded-full bg-systemGreen/15 px-3 py-1">
              <SystemIcon
                name="checkmark.circle.fill"
                mdName="CheckCircle2"
                size={14}
                color="systemGreen"
              />
              <Text className="text-[12px] font-semibold text-systemGreen">
                OpenWhispr keyboard active
              </Text>
            </View>
            {hasDictated ? (
              <RNAnimated.View
                style={{ transform: [{ scale: readyCheckScale }] }}
                className="flex-row items-center gap-1 rounded-full bg-systemGreen px-2.5 py-1"
              >
                <SystemIcon name="checkmark" mdName="Check" size={12} color="white" />
                <Text className="text-[12px] font-semibold text-white">Done</Text>
              </RNAnimated.View>
            ) : null}
          </View>

          <View className="overflow-hidden rounded-2xl border border-separator bg-secondarySystemGroupedBackground">
            <View className="flex-row items-center gap-3 border-b border-separator px-4 py-2.5">
              <Text className="w-16 text-[14px] text-tertiaryLabel">To</Text>
              <View className="flex-row items-center gap-1.5 rounded-full bg-quaternarySystemFill py-1 pl-1 pr-2.5">
                <View className="h-5 w-5 items-center justify-center rounded-full bg-brand">
                  <Text className="text-[10px] font-bold text-white">T</Text>
                </View>
                <Text className="text-[13px] font-semibold text-label">Tim</Text>
              </View>
            </View>
            <View className="flex-row items-center gap-3 border-b border-separator px-4 py-2.5">
              <Text className="w-16 text-[14px] text-tertiaryLabel">Subject</Text>
              <Text className="text-[14px] font-medium text-label">Quick sync</Text>
            </View>
            {liveAvailable ? (
              <View className="px-4 pb-4 pt-3">
                <Text className="mb-1 text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
                  Read this aloud
                </Text>
                <Text className="mb-3 text-[15px] font-medium leading-[21px] text-secondaryLabel">
                  “{SAMPLE_EMAIL}”
                </Text>
                <View className="rounded-xl border border-separator bg-systemBackground px-3 py-2.5">
                  <TextInput
                    ref={input}
                    accessibilityLabel="Your dictated email"
                    value={value}
                    onChangeText={(text) => {
                      setValue(text);
                      if (dismissOnInsert.current && text.trim()) {
                        dismissOnInsert.current = false;
                        Keyboard.dismiss();
                      }
                    }}
                    autoFocus
                    multiline
                    placeholder="Your words appear here…"
                    placeholderTextColor={iosColor('tertiaryLabel')}
                    style={[styles.emailInput, { color: iosColor('label') }]}
                    textAlignVertical="top"
                    autoCorrect={false}
                    scrollEnabled
                  />
                </View>
              </View>
            ) : (
              <View className="gap-4 px-4 pb-4 pt-3">
                <View>
                  <Text className="mb-2 text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
                    You say
                  </Text>
                  <Text className="text-[15px] leading-[21px] text-secondaryLabel">
                    “{SAMPLE_EMAIL}”
                  </Text>
                </View>
                <View>
                  <Text className="mb-2 text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
                    OpenWhispr writes
                  </Text>
                  <Text className="text-[16px] leading-[22px] text-label">{EXAMPLE_EMAIL}</Text>
                </View>
              </View>
            )}
          </View>

          <Text
            accessibilityRole={shownError ? 'alert' : undefined}
            accessibilityLiveRegion="polite"
            className={`mt-3 text-[13px] ${shownError ? 'text-systemRed' : 'text-secondaryLabel'}`}
          >
            {shownError ?? note}
          </Text>

          <View className="mt-4 flex-row items-center justify-center">
            <AppIcon source={GMAIL_ICON} size={18} />
            <AppIcon source={MAIL_ICON} size={16} overlap />
            <AppIcon source={OUTLOOK_ICON} size={27} overlap />
            <Text className="ml-2.5 text-[12px] text-tertiaryLabel">works in any email app</Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </OnboardingShell>
  );
}

function AppIcon({
  source,
  overlap,
  size = 18,
}: {
  source: ImageSourcePropType;
  overlap?: boolean;
  size?: number;
}): ReactElement {
  return (
    <View
      className={`h-7 w-7 items-center justify-center overflow-hidden rounded-full border-2 border-systemBackground bg-white ${
        overlap ? '-ml-2.5' : ''
      }`}
    >
      <Image source={source} resizeMode="contain" style={{ height: size, width: size }} />
    </View>
  );
}

/**
 * Native-styled miniature iOS keyboard bar with a glowing globe key and rising
 * keyboard picker popover that highlights OpenWhispr.
 */
function AnimatedKeyboardSwitchPreview(): ReactElement {
  const isDark = useColorScheme() === 'dark';
  const unhighlightedText = isDark ? UNHIGHLIGHTED_TEXT_DARK : UNHIGHLIGHTED_TEXT_LIGHT;
  const progress = useSharedValue(0);
  const pulse = useSharedValue(0);

  useEffect(() => {
    progress.value = withRepeat(
      withSequence(
        withTiming(0, { duration: 0 }),
        withDelay(650, withTiming(1, { duration: 680, easing: Easing.out(Easing.cubic) })),
        withDelay(1300, withTiming(0, { duration: 300 })),
      ),
      -1,
      false,
    );
    pulse.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 900, easing: Easing.out(Easing.cubic) }),
        withTiming(0, { duration: 900, easing: Easing.out(Easing.cubic) }),
      ),
      -1,
      false,
    );
  }, [progress, pulse]);

  const globeRingStyle = useAnimatedStyle(() => ({
    opacity: 0.25 + pulse.value * 0.45,
    transform: [{ scale: 1 + pulse.value * 0.14 }],
  }));

  return (
    <View className="w-full max-w-[300px] items-start">
      {/* Rising iOS keyboard picker popover anchored above the globe key */}
      <View
        style={styles.popoverCard}
        className="mb-2.5 ml-1 w-[212px] overflow-hidden rounded-2xl border border-separator bg-secondarySystemGroupedBackground"
      >
        <PopoverRow label="Keyboard Settings…" muted />
        <Divider />
        <PopoverRow label="English (US)" />
        <Divider />
        <HighlightedRow
          label="OpenWhispr"
          progress={progress}
          unhighlightedText={unhighlightedText}
        />
      </View>

      {/* Miniature keyboard bottom strip showing the glowing globe key */}
      <View className="w-full rounded-2xl border border-separator bg-secondarySystemGroupedBackground px-3 pb-3 pt-2.5">
        <View className="flex-row items-center gap-1.5">
          <MiniKey label="123" width={46} />
          <View className="h-[32px] flex-1 items-center justify-center rounded-lg bg-tertiarySystemFill">
            <Text className="text-[12px] font-medium text-secondaryLabel">space</Text>
          </View>
          <MiniKey label="return" width={58} />
        </View>

        <View className="mt-2.5 flex-row items-center justify-between px-1">
          <View className="relative items-center justify-center">
            <Animated.View
              pointerEvents="none"
              style={[styles.globePulseRing, globeRingStyle]}
              className="absolute h-10 w-10 rounded-full bg-primary/25"
            />
            <View className="h-8 w-8 items-center justify-center rounded-full bg-primary">
              <SystemIcon name="globe" mdName="Globe" size={16} color="white" />
            </View>
          </View>
          <Text className="text-[11px] font-medium text-tertiaryLabel">
            Hold globe → select OpenWhispr
          </Text>
          <View className="h-8 w-8 items-center justify-center">
            <SystemIcon name="mic" mdName="Mic" size={15} color="tertiaryLabel" />
          </View>
        </View>
      </View>
    </View>
  );
}

function MiniKey({ label, width }: { label: string; width: number }): ReactElement {
  return (
    <View
      style={{ width }}
      className="h-[32px] items-center justify-center rounded-lg bg-quaternarySystemFill"
    >
      <Text className="text-[11px] font-medium text-secondaryLabel">{label}</Text>
    </View>
  );
}

function PopoverRow({ label, muted }: { label: string; muted?: boolean }) {
  return (
    <View style={{ height: ROW_HEIGHT }} className="flex-row items-center justify-between px-3.5">
      <Text className={`text-[15px] ${muted ? 'text-secondaryLabel' : 'text-label'}`}>{label}</Text>
    </View>
  );
}

function HighlightedRow({
  label,
  progress,
  unhighlightedText,
}: {
  label: string;
  progress: SharedValue<number>;
  unhighlightedText: string;
}) {
  const bgStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(progress.value, [0, 1], [TRANSPARENT, HIGHLIGHT_BG]),
  }));
  const textStyle = useAnimatedStyle(() => ({
    color: interpolateColor(progress.value, [0, 1], [unhighlightedText, HIGHLIGHT_TEXT]),
  }));

  return (
    <Animated.View
      style={[{ height: ROW_HEIGHT }, bgStyle]}
      className="flex-row items-center justify-between px-3.5"
    >
      <Animated.Text style={[styles.highlightedRowLabel, textStyle]}>{label}</Animated.Text>
      <SystemIcon name="checkmark" mdName="Check" size={14} color="white" />
    </Animated.View>
  );
}

function Divider() {
  return <View className="ml-3.5 h-px bg-separator" />;
}

const styles = StyleSheet.create({
  popoverCard: {
    shadowColor: '#000000',
    shadowOpacity: 0.12,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  globePulseRing: {
    zIndex: -1,
  },
  highlightedRowLabel: {
    fontFamily: AppFont.semibold,
    fontSize: 15,
    fontWeight: '600',
  },
  emailInput: {
    minHeight: 88,
    fontFamily: AppFont.regular,
    fontSize: 16,
    fontWeight: '400',
    lineHeight: 22,
  },
});
