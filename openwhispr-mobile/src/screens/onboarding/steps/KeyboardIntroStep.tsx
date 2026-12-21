import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  ScrollView,
  type AppStateStatus,
  View,
} from 'react-native';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { AnimatedKeyboardPreview } from '@/components/onboarding/AnimatedKeyboardPreview';
import { FullAccessReasons } from '@/components/onboarding/FullAccessReasons';
import { InstructionOverlay } from '@/components/onboarding/InstructionOverlay';
import { Text } from '@/components/ui/Text';
import { iosColor } from '@/config/colors';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { isKeyboardInstalled } from '@/lib/keyboardInstallation';
import { startKeyboardPipTutorial, stopKeyboardPipTutorial } from '@/lib/keyboardPipTutorial';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';

const STEPS = [
  'Tap Keyboards',
  'Turn on OpenWhispr and Allow Full Access',
  'Tap Allow on the popup, then come back',
];

export function KeyboardIntroStep() {
  const { goNext, goBack, progress } = useOnboardingStep('keyboard-intro');
  const setKeyboardInstalled = useOnboardingStore((s) => s.setKeyboardInstalled);
  const skipKeyboardSetup = useOnboardingStore((s) => s.skipKeyboardSetup);
  const replaying = useOnboardingStore((s) => s.replaying);
  const [installedOnArrival] = useState(() => isKeyboardInstalled());
  const [openedSettings, setOpenedSettings] = useState(false);
  const [checkingSettings, setCheckingSettings] = useState(false);
  const [detectedOnReturn, setDetectedOnReturn] = useState(false);
  const [hasReturned, setHasReturned] = useState(false);
  const [settingsLaunchPending, setSettingsLaunchPending] = useState(false);
  const leftAppRef = useRef(false);
  const openedSettingsRef = useRef(false);
  const settingsLaunchInFlightRef = useRef(false);
  const skipCheckRef = useRef(false);
  const advancingRef = useRef(false);

  const stopPipTutorial = useCallback(() => {
    stopKeyboardPipTutorial();
  }, []);

  const advance = useCallback(async (): Promise<void> => {
    if (advancingRef.current) return;
    advancingRef.current = true;
    try {
      stopPipTutorial();
      await setKeyboardInstalled(true);
      await goNext();
    } catch (error) {
      advancingRef.current = false;
      setCheckingSettings(false);
      setHasReturned(true);
      Alert.alert('Could not continue', describeOnboardingError(error, 'Try again.'));
    }
  }, [goNext, setKeyboardInstalled, stopPipTutorial]);

  // Mirror MicrophoneStep's auto-skip pattern: if the OpenWhispr keyboard is
  // already enabled in iOS, advance immediately without showing this screen.
  // A replay shows it anyway, so Reset onboarding can walk through setup again.
  useEffect(() => {
    if (skipCheckRef.current) return;
    skipCheckRef.current = true;
    if (installedOnArrival && !replaying) {
      stopPipTutorial();
      void advance();
    }
  }, [advance, installedOnArrival, replaying, stopPipTutorial]);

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
        // "Checking…" pill during the window and advance as soon as detected.
        let attempts = 0;
        const maxAttempts = 5;
        stopPolling();
        if (openedSettingsRef.current) {
          setCheckingSettings(true);
        }
        const tryDetect = () => {
          if (isKeyboardInstalled()) {
            stopPolling();
            stopPipTutorial();
            setCheckingSettings(false);
            setDetectedOnReturn(true);
            safeHaptics('success');
            void advance();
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
  }, [advance, stopPipTutorial]);

  const openSettings = useCallback(async () => {
    if (settingsLaunchInFlightRef.current) return;
    settingsLaunchInFlightRef.current = true;
    openedSettingsRef.current = true;
    setSettingsLaunchPending(true);
    setOpenedSettings(true);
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
    stopPipTutorial();
    await skipKeyboardSetup('keyboard-intro');
  }, [skipKeyboardSetup, stopPipTutorial]);

  const completedSteps = useMemo<ReadonlySet<number> | undefined>(() => {
    if (detectedOnReturn || (replaying && installedOnArrival && !openedSettings)) {
      return new Set([0, 1]);
    }
    return undefined;
  }, [detectedOnReturn, installedOnArrival, openedSettings, replaying]);

  const content =
    replaying && installedOnArrival && !openedSettings
      ? {
          title: 'The keyboard is already on.',
          titleAccent: 'already on',
          subtitle: 'OpenWhispr is enabled in Settings. Continue, or walk through setup again.',
          ctaLabel: 'Continue',
          onCta: advance,
          secondaryCtaLabel: 'Open Settings',
          onSecondaryCta: openSettings,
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
      onSkip={handleSkip}
      skipLabel="Set up later"
      ctaDisabled={settingsLaunchPending || checkingSettings}
      ctaLoading={settingsLaunchPending}
    >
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
        <AnimatedKeyboardPreview />
        <InstructionOverlay
          title="Steps to activate"
          steps={STEPS}
          completedIndices={completedSteps}
        />
        <FullAccessReasons />
      </ScrollView>
    </OnboardingShell>
  );
}
