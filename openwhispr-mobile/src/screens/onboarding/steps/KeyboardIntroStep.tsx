import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  ScrollView,
  type AppStateStatus,
  View,
} from 'react-native';
import { OnboardingConfirmedView } from '@/components/onboarding/OnboardingConfirmedView';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { FullAccessReasons } from '@/components/onboarding/FullAccessReasons';
import { InstructionOverlay } from '@/components/onboarding/InstructionOverlay';
import { Text } from '@/components/ui/Text';
import { iosColor } from '@/config/colors';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { isKeyboardInstalled } from '@/lib/keyboardInstallation';
import { startKeyboardPipTutorial, stopKeyboardPipTutorial } from '@/lib/keyboardPipTutorial';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';

const ARRIVAL_CONFIRM_DELAY_MS = 500;
const CONFIRM_ADVANCE_MS = 850;

const STEPS = [
  'Tap Keyboards',
  'Turn on OpenWhispr and Allow Full Access',
  'Tap Allow on the popup, then come back',
];

export function KeyboardIntroStep() {
  const { goNext, goBack, progress } = useOnboardingStep('keyboard-intro');
  const reducedMotion = useReducedMotion();
  const setKeyboardInstalled = useOnboardingStore((s) => s.setKeyboardInstalled);
  const skipKeyboardSetup = useOnboardingStore((s) => s.skipKeyboardSetup);
  const [installedOnArrival] = useState(() => isKeyboardInstalled());
  const [checkingSettings, setCheckingSettings] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [hasReturned, setHasReturned] = useState(false);
  const [settingsLaunchPending, setSettingsLaunchPending] = useState(false);
  const leftAppRef = useRef(false);
  const openedSettingsRef = useRef(false);
  const settingsLaunchInFlightRef = useRef(false);
  const confirmingRef = useRef(false);
  const advancingRef = useRef(false);
  const mountedRef = useRef(true);
  const delayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (delayTimerRef.current) {
      clearTimeout(delayTimerRef.current);
      delayTimerRef.current = null;
    }
    if (advanceTimerRef.current) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      clearTimers();
    };
  }, [clearTimers]);

  const stopPipTutorial = useCallback(() => {
    stopKeyboardPipTutorial();
  }, []);

  const advance = useCallback(async (): Promise<void> => {
    if (advancingRef.current) return;
    clearTimers();
    advancingRef.current = true;
    try {
      stopPipTutorial();
      await setKeyboardInstalled(true);
      await goNext();
    } catch (error) {
      advancingRef.current = false;
      confirmingRef.current = false;
      if (mountedRef.current) {
        setConfirmed(false);
        setCheckingSettings(false);
        setHasReturned(true);
      }
      Alert.alert('Could not continue', describeOnboardingError(error, 'Try again.'));
    }
  }, [clearTimers, goNext, setKeyboardInstalled, stopPipTutorial]);

  const confirmAndAdvance = useCallback(
    (delayMs: number) => {
      if (confirmingRef.current || advancingRef.current) return;
      confirmingRef.current = true;
      stopPipTutorial();

      const triggerConfirm = () => {
        if (!mountedRef.current) return;
        setCheckingSettings(false);
        setHasReturned(false);
        setConfirmed(true);
        safeHaptics('success');
        advanceTimerRef.current = setTimeout(
          () => {
            advanceTimerRef.current = null;
            void advance();
          },
          reducedMotion ? 250 : CONFIRM_ADVANCE_MS,
        );
      };

      if (delayMs > 0 && !reducedMotion) {
        delayTimerRef.current = setTimeout(() => {
          delayTimerRef.current = null;
          triggerConfirm();
        }, delayMs);
      } else {
        triggerConfirm();
      }
    },
    [advance, reducedMotion, stopPipTutorial],
  );

  // If the keyboard is already enabled on arrival, pause briefly so the step
  // registers, then show the "Keyboard enabled" confirmation and move on.
  useEffect(() => {
    if (installedOnArrival) {
      confirmAndAdvance(ARRIVAL_CONFIRM_DELAY_MS);
    }
  }, [confirmAndAdvance, installedOnArrival]);

  useEffect(() => {
    let pollHandle: ReturnType<typeof setInterval> | null = null;
    const stopPolling = () => {
      if (pollHandle) {
        clearInterval(pollHandle);
        pollHandle = null;
      }
    };

    const subscription = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background' || next === 'inactive') {
        leftAppRef.current = true;
      } else if (next === 'active' && leftAppRef.current) {
        leftAppRef.current = false;
        stopPipTutorial();

        // iOS may take a moment to update its keyboard registry after the
        // user toggles a custom keyboard on. Poll for ~1s; show a subtle
        // "Checking…" pill during the window, then confirm and advance.
        let attempts = 0;
        const maxAttempts = 5;
        stopPolling();
        if (openedSettingsRef.current) {
          setCheckingSettings(true);
        }
        const tryDetect = () => {
          if (isKeyboardInstalled()) {
            stopPolling();
            confirmAndAdvance(0);
            return true;
          }
          attempts += 1;
          if (attempts >= maxAttempts) {
            stopPolling();
            setCheckingSettings(false);
            if (openedSettingsRef.current) setHasReturned(true);
          }
          return false;
        };
        if (!tryDetect()) {
          pollHandle = setInterval(tryDetect, 200);
        }
      }
    });
    return () => {
      subscription.remove();
      stopPolling();
      stopPipTutorial();
    };
  }, [confirmAndAdvance, stopPipTutorial]);

  const openSettings = useCallback(async () => {
    if (settingsLaunchInFlightRef.current) return;
    settingsLaunchInFlightRef.current = true;
    openedSettingsRef.current = true;
    setSettingsLaunchPending(true);
    setHasReturned(false);

    try {
      await startKeyboardPipTutorial();
      await Linking.openSettings();
    } finally {
      setSettingsLaunchPending(false);
      settingsLaunchInFlightRef.current = false;
    }
  }, []);

  const handleSkip = useCallback(async () => {
    clearTimers();
    stopPipTutorial();
    await skipKeyboardSetup('keyboard-intro');
  }, [clearTimers, skipKeyboardSetup, stopPipTutorial]);

  const content = confirmed
    ? {
        title: 'Use OpenWhispr in any app.',
        titleAccent: 'any app',
        subtitle: 'Turn on the keyboard in Settings — a floating guide will walk you through.',
      }
    : hasReturned
      ? {
          title: 'Did you enable the keyboard?',
          titleAccent: 'enable',
          subtitle:
            'We didn’t detect the keyboard yet. Make sure both toggles are on, then try again.',
          ctaLabel: 'Try again',
          onCta: openSettings,
          secondaryCtaLabel: "I've enabled it",
          onSecondaryCta: advance,
        }
      : {
          title: 'Use OpenWhispr in any app.',
          titleAccent: 'any app',
          subtitle: 'Turn on the keyboard in Settings — a floating guide will walk you through.',
          ctaLabel: 'Open Settings',
          onCta: openSettings,
        };

  return (
    <OnboardingShell
      {...content}
      progress={progress}
      onBack={goBack}
      onSkip={confirmed ? undefined : handleSkip}
      skipLabel="Set up later"
      ctaDisabled={
        (installedOnArrival && !hasReturned) || settingsLaunchPending || checkingSettings
      }
      ctaLoading={settingsLaunchPending}
    >
      {confirmed ? (
        <OnboardingConfirmedView title="Keyboard enabled" subtitle="Ready to use in any app" />
      ) : (
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerClassName="flex-grow justify-center gap-3.5 pb-2"
        >
          {checkingSettings ? (
            <View
              accessibilityLiveRegion="polite"
              className="flex-row items-center gap-2 self-center rounded-full border border-separator bg-secondarySystemGroupedBackground px-3.5 py-1.5"
            >
              <ActivityIndicator size="small" color={iosColor('secondaryLabel')} />
              <Text className="text-[13px] font-medium text-secondaryLabel">Checking…</Text>
            </View>
          ) : null}
          <InstructionOverlay title="Steps to activate" steps={STEPS} />
          <FullAccessReasons />
        </ScrollView>
      )}
    </OnboardingShell>
  );
}
