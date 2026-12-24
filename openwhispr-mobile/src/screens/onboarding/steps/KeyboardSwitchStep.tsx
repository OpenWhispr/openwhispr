import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Animated as RNAnimated,
  Easing as RNEasing,
  Image,
  Keyboard,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type ImageSourcePropType,
  type TextInputInstance,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { OnboardingConfirmedView } from '@/components/onboarding/OnboardingConfirmedView';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useKeyboardHeartbeat } from '@/hooks/useKeyboardHeartbeat';
import { useReducedMotionFlag } from '@/hooks/useMotion';
import { useOnboardingPracticeMode } from '@/hooks/useOnboardingPracticeMode';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';
import { OnboardingError, describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { hasRealAccountHistory } from '@/sync/syncIdentity';
import { addKeyboardStatusChangedListener } from '../../../../modules/app-group-storage/src';
import { KeyboardSwitchHelpSheet } from './KeyboardSwitchHelpSheet';

const SWITCH_CONFIRM_MS = 850;
const REDUCED_MOTION_CONFIRM_MS = 250;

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
  const handleConfirmed = useCallback(() => setPhase('dictate'), []);
  const handleSkipKeyboard = useCallback(
    () => skipKeyboardSetup('keyboard-switch'),
    [skipKeyboardSetup],
  );

  if (phase === 'dictate') {
    return <InPlaceDictationView progress={progress} onBack={goBack} onContinue={goNext} />;
  }

  return (
    <SwitchPhaseView
      progress={progress}
      returningUser={returningUser}
      onBack={goBack}
      onConfirmed={handleConfirmed}
      onReturningComplete={goNext}
      onSkip={handleSkipKeyboard}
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
  const reducedMotion = useReducedMotionFlag();
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const [helpVisible, setHelpVisible] = useState(false);
  const switchInputRef = useRef<TextInputInstance>(null);
  const skippingRef = useRef(false);

  const handleSwitchConfirmed = useCallback((): void => {
    if (returningUser) {
      setAdvanceError(null);
      onReturningComplete().catch((error: unknown) => {
        Keyboard.dismiss();
        setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
      });
      return;
    }
    onConfirmed();
  }, [onConfirmed, onReturningComplete, returningUser]);

  const detected = useKeyboardHeartbeat(
    handleSwitchConfirmed,
    reducedMotion ? REDUCED_MOTION_CONFIRM_MS : SWITCH_CONFIRM_MS,
  );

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

  const handleHelpSkip = useCallback(async (): Promise<void> => {
    try {
      await handleSkip();
    } catch (error) {
      Keyboard.dismiss();
      setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
    }
  }, [handleSkip]);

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
        onBack={detected && !advanceError ? undefined : onBack}
        onHelp={detected ? undefined : openHelp}
        onSkip={detected ? undefined : handleSkip}
        title="Switch to OpenWhispr."
        titleAccent="OpenWhispr"
        subtitle="Two quick steps on the keyboard below."
        ctaLabel={detected && !advanceError ? undefined : advanceError ? 'Retry' : 'I switched'}
        onCta={detected && !advanceError ? undefined : handlePrimaryCta}
      >
        {advanceError ? (
          <Text accessibilityRole="alert" className="text-systemRed">
            {advanceError}
          </Text>
        ) : null}
        <View className="flex-1 justify-start pt-1">
          {detected ? (
            <OnboardingConfirmedView title="Ready" subtitle="Switch to OpenWhispr in any app" />
          ) : (
            <KeyboardSwitchGuide />
          )}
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
        onSkip={handleHelpSkip}
      />
    </>
  );
}

function InPlaceDictationView({
  progress,
  onBack,
  onContinue,
}: {
  progress: ReturnType<typeof useOnboardingStep>['progress'];
  onBack: () => Promise<void>;
  onContinue: () => Promise<void>;
}): ReactElement {
  const reducedMotion = useReducedMotionFlag();
  const { palette } = useThemePalette();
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
    dismissOnInsert.current = false;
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
              dismissOnInsert.current = false;
              setStatus('idle');
              setValue('');
              setError(null);
              input.current?.focus();
            }
      }
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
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
                  placeholderTextColor={palette.textTertiary}
                  style={[styles.emailInput, { color: palette.textPrimary }]}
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
 * Clear, non-interactive 2-step guide with a left-aligned downward pointer
 * directing attention straight to the real iOS globe key below the screen —
 * avoiding a fake miniature keyboard that users try to tap directly.
 */
function KeyboardSwitchGuide(): ReactElement {
  const reducedMotion = useReducedMotionFlag();
  const arrowY = useRef(new RNAnimated.Value(0)).current;

  useEffect(() => {
    if (reducedMotion) {
      arrowY.setValue(0);
      return;
    }
    const loop = RNAnimated.loop(
      RNAnimated.sequence([
        RNAnimated.timing(arrowY, {
          toValue: 6,
          duration: 650,
          easing: RNEasing.inOut(RNEasing.quad),
          useNativeDriver: true,
        }),
        RNAnimated.timing(arrowY, {
          toValue: 0,
          duration: 650,
          easing: RNEasing.inOut(RNEasing.quad),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [arrowY, reducedMotion]);

  return (
    <View className="w-full gap-4">
      <View className="w-full rounded-2xl border border-separator bg-secondarySystemGroupedBackground p-4">
        <View className="gap-3.5">
          <View className="flex-row items-center gap-3">
            <View className="h-7 w-7 items-center justify-center rounded-full bg-primary/15">
              <Text className="text-[13px] font-semibold text-primary">1</Text>
            </View>
            <View className="flex-1 flex-row flex-wrap items-center gap-1.5">
              <Text className="text-[15px] leading-[21px] text-label">Press and hold</Text>
              <View className="h-6 w-6 items-center justify-center rounded-full bg-quaternarySystemFill">
                <SystemIcon name="globe" mdName="Globe" size={14} color="label" />
              </View>
              <Text className="text-[15px] leading-[21px] text-label">
                in the bottom-left corner
              </Text>
            </View>
          </View>

          <View className="ml-10 h-px bg-separator" />

          <View className="flex-row items-center gap-3">
            <View className="h-7 w-7 items-center justify-center rounded-full bg-primary/15">
              <Text className="text-[13px] font-semibold text-primary">2</Text>
            </View>
            <Text className="flex-1 text-[15px] leading-[21px] text-label">
              Choose <Text className="font-semibold text-primary">OpenWhispr</Text> from the list
            </Text>
          </View>
        </View>
      </View>

      <View className="flex-row items-center gap-2.5 pl-2">
        <RNAnimated.View
          style={{ transform: [{ translateY: arrowY }] }}
          className="h-9 w-9 items-center justify-center rounded-full bg-primary/15"
        >
          <SystemIcon name="arrow.down" mdName="ArrowDown" size={18} color="brand" />
        </RNAnimated.View>
        <Text className="text-[14px] font-medium text-secondaryLabel">
          Look for the globe icon at the bottom-left below
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  emailInput: {
    minHeight: 88,
    fontFamily: AppFont.regular,
    fontSize: 16,
    fontWeight: '400',
    lineHeight: 22,
  },
});
