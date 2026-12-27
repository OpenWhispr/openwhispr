import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
import { useReducedMotionFlag } from '@/hooks/useMotion';
import { useThemePalette } from '@/hooks/useThemePalette';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { isKeyboardInstalled } from '@/lib/keyboardInstallation';
import { startKeyboardPipTutorial, stopKeyboardPipTutorial } from '@/lib/keyboardPipTutorial';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';

const ARRIVAL_CONFIRM_DELAY_MS = 500;
const CONFIRM_ADVANCE_MS = 850;
const REDUCED_MOTION_CONFIRM_MS = 250;

const STEPS = [
  'Tap Keyboards',
  'Turn on OpenWhispr and Allow Full Access',
  'Tap Allow on the popup, then come back',
];

export function KeyboardIntroStep() {
  const { goNext, goBack, progress } = useOnboardingStep('keyboard-intro');
  const { palette } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const setKeyboardInstalled = useOnboardingStore((s) => s.setKeyboardInstalled);
  const skipKeyboardSetup = useOnboardingStore((s) => s.skipKeyboardSetup);
  const [installedOnArrival] = useState(() => isKeyboardInstalled());
  const [checkingSettings, setCheckingSettings] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [hasReturned, setHasReturned] = useState(false);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const [settingsLaunchPending, setSettingsLaunchPending] = useState(false);
  const leftAppRef = useRef(false);
  const openedSettingsRef = useRef(false);
  const settingsLaunchInFlightRef = useRef(false);
  const confirmingRef = useRef(false);
  const advancingRef = useRef(false);
  const mountedRef = useRef(true);
  const pollHandleRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const delayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollHandleRef.current) {
      clearInterval(pollHandleRef.current);
      pollHandleRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    stopPolling();
    if (delayTimerRef.current) {
      clearTimeout(delayTimerRef.current);
      delayTimerRef.current = null;
    }
    if (advanceTimerRef.current) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, [stopPolling]);

  useEffect(() => {
    mountedRef.current = true;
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
    setAdvanceError(null);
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
        setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
      }
    }
  }, [clearTimers, goNext, setKeyboardInstalled, stopPipTutorial]);

  const confirmAndAdvance = useCallback(
    (delayMs: number) => {
      if (confirmingRef.current || advancingRef.current || !mountedRef.current) return;
      confirmingRef.current = true;
      stopPipTutorial();

      const triggerConfirm = () => {
        if (!mountedRef.current) return;
        setCheckingSettings(false);
        setHasReturned(false);
        setAdvanceError(null);
        setConfirmed(true);
        safeHaptics('success');
        advanceTimerRef.current = setTimeout(
          () => {
            advanceTimerRef.current = null;
            void advance();
          },
          reducedMotionRef.current ? REDUCED_MOTION_CONFIRM_MS : CONFIRM_ADVANCE_MS,
        );
      };

      if (delayMs > 0 && !reducedMotionRef.current) {
        delayTimerRef.current = setTimeout(() => {
          delayTimerRef.current = null;
          triggerConfirm();
        }, delayMs);
      } else {
        triggerConfirm();
      }
    },
    [advance, stopPipTutorial],
  );

  // If the keyboard is already enabled on arrival, pause briefly so the step
  // registers, then show the "Keyboard enabled" confirmation and move on.
  useEffect(() => {
    if (installedOnArrival) {
      confirmAndAdvance(ARRIVAL_CONFIRM_DELAY_MS);
    }
  }, [confirmAndAdvance, installedOnArrival]);

  useEffect(() => {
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
            if (mountedRef.current) {
              setCheckingSettings(false);
              if (openedSettingsRef.current) setHasReturned(true);
            }
          }
          return false;
        };
        if (!tryDetect()) {
          pollHandleRef.current = setInterval(tryDetect, 200);
        }
      }
    });
    return () => {
      subscription.remove();
      stopPolling();
      stopPipTutorial();
    };
  }, [confirmAndAdvance, stopPipTutorial, stopPolling]);

  const openSettings = useCallback(async () => {
    if (settingsLaunchInFlightRef.current) return;
    settingsLaunchInFlightRef.current = true;
    openedSettingsRef.current = true;
    setSettingsLaunchPending(true);
    setHasReturned(false);

    try {
      await startKeyboardPipTutorial();
      if (!mountedRef.current) return;
      await Linking.openSettings();
    } finally {
      if (mountedRef.current) setSettingsLaunchPending(false);
      settingsLaunchInFlightRef.current = false;
    }
  }, []);

  const handleBack = useCallback(async () => {
    clearTimers();
    confirmingRef.current = false;
    stopPipTutorial();
    await goBack();
  }, [clearTimers, goBack, stopPipTutorial]);

  const handleSkip = useCallback(async () => {
    clearTimers();
    confirmingRef.current = false;
    stopPipTutorial();
    await skipKeyboardSetup('keyboard-intro');
  }, [clearTimers, skipKeyboardSetup, stopPipTutorial]);

  if (advanceError) {
    return (
      <OnboardingShell
        progress={progress}
        onBack={handleBack}
        title="Keyboard is ready"
        subtitle={advanceError}
        ctaLabel="Retry"
        onCta={advance}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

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
      onBack={confirmed ? undefined : handleBack}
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
              <ActivityIndicator size="small" color={palette.textSecondary} />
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
