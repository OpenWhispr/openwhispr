import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, View } from 'react-native';
import { OnboardingConfirmedView } from '@/components/onboarding/OnboardingConfirmedView';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { useReducedMotionFlag } from '@/hooks/useMotion';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { getExpoAudioModule } from '@/utils/expoAudio';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';
import { AppGroupStorage } from '../../../../modules/app-group-storage/src';

type PermissionState = 'checking' | 'undetermined' | 'denied' | 'unavailable';

type RecordingPermissionStatus = { granted: boolean; canAskAgain: boolean };

const ARRIVAL_CONFIRM_DELAY_MS = 500;
const CONFIRM_ADVANCE_MS = 850;
const REDUCED_MOTION_CONFIRM_MS = 250;

export function MicrophoneStep() {
  const { goNext, goBack, progress } = useOnboardingStep('microphone');
  const reducedMotion = useReducedMotionFlag();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const setPermissionGranted = useOnboardingStore((s) => s.setPermissionGranted);
  const [state, setState] = useState<PermissionState>('checking');
  const [requesting, setRequesting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const requestingRef = useRef(false);
  const confirmingRef = useRef(false);
  const advancedRef = useRef(false);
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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimers();
    };
  }, [clearTimers]);

  // Marks the permission as granted and moves on, exactly once — guards against
  // the mount check, the AppState re-check, and the request all racing to advance.
  const advance = useCallback(async () => {
    if (advancedRef.current) return;
    clearTimers();
    advancedRef.current = true;
    setAdvanceError(null);
    // The native side refuses to warm the dictation mic without permission, so
    // a just-granted permission has to be announced — otherwise warming waits
    // for the next foreground and the keyboard stays "not ready" until then.
    AppGroupStorage.armWarmMic();
    try {
      await setPermissionGranted('microphone', true);
      await goNext();
    } catch (error) {
      advancedRef.current = false;
      confirmingRef.current = false;
      if (mountedRef.current) {
        setConfirming(false);
        setConfirmed(false);
        setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
      }
    }
  }, [clearTimers, goNext, setPermissionGranted]);

  const confirmAndAdvance = useCallback(
    (delayMs: number) => {
      if (confirmingRef.current || advancedRef.current || !mountedRef.current) return;
      confirmingRef.current = true;
      setConfirming(true);

      const triggerConfirm = () => {
        if (!mountedRef.current) return;
        safeHaptics('success');
        setConfirmed(true);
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
    [advance],
  );

  const applyStatus = useCallback(
    (status: RecordingPermissionStatus, isInitialMount: boolean) => {
      if (!mountedRef.current) return;
      if (status.granted) {
        setState('undetermined');
        confirmAndAdvance(isInitialMount ? ARRIVAL_CONFIRM_DELAY_MS : 0);
        return;
      }
      setState(status.canAskAgain ? 'undetermined' : 'denied');
    },
    [confirmAndAdvance],
  );

  // Initial permission check on mount.
  useEffect(() => {
    const audio = getExpoAudioModule();
    if (!audio) {
      setState('unavailable');
      return;
    }
    audio.AudioModule.getRecordingPermissionsAsync()
      .then((status) => applyStatus(status, true))
      .catch(() => {
        if (mountedRef.current) setState('undetermined');
      });
  }, [applyStatus]);

  // Re-check whenever the app returns to the foreground so a grant made in
  // Settings triggers the confirmation beat and advances automatically. Skipped
  // while our own system prompt is in flight (handled by handleAllow).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' || requestingRef.current) return;
      const audio = getExpoAudioModule();
      if (!audio) return;
      audio.AudioModule.getRecordingPermissionsAsync()
        .then((status) => applyStatus(status, false))
        .catch(() => {});
    });
    return () => subscription.remove();
  }, [applyStatus]);

  const handleBack = useCallback(async () => {
    clearTimers();
    confirmingRef.current = false;
    await goBack();
  }, [clearTimers, goBack]);

  const handleAllow = useCallback(async () => {
    const audio = getExpoAudioModule();
    if (!audio) {
      await goNext();
      return;
    }

    setRequesting(true);
    requestingRef.current = true;
    try {
      const result = await audio.AudioModule.requestRecordingPermissionsAsync();
      if (!mountedRef.current) return;

      if (result.granted) {
        confirmAndAdvance(0);
        return;
      }

      await setPermissionGranted('microphone', false);
      if (!mountedRef.current) return;

      if (!result.canAskAgain) {
        setState('denied');
        Alert.alert(
          'Microphone access blocked',
          'Open Settings to grant OpenWhispr access. You can continue setup for now.',
          [
            { text: 'Open Settings', onPress: () => Linking.openSettings() },
            {
              text: 'Continue',
              style: 'cancel',
              onPress: () =>
                goNext().catch((error: unknown) =>
                  Alert.alert(
                    'Could not continue',
                    describeOnboardingError(error, 'Could not save progress.'),
                  ),
                ),
            },
          ],
        );
        return;
      }

      await goNext();
    } finally {
      if (mountedRef.current) setRequesting(false);
      requestingRef.current = false;
    }
  }, [confirmAndAdvance, goNext, setPermissionGranted]);

  const handleOpenSettings = useCallback(() => {
    Linking.openSettings();
  }, []);

  const handleSkip = useCallback(async () => {
    await goNext();
  }, [goNext]);

  if (advanceError) {
    return (
      <OnboardingShell
        progress={progress}
        onBack={handleBack}
        title="Microphone is ready"
        subtitle={advanceError}
        ctaLabel="Retry"
        onCta={advance}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

  // Keep the background quiet while the instant mount check runs.
  if (state === 'checking') {
    return <View className="flex-1 bg-systemBackground" />;
  }

  if (state === 'denied' && !confirmed) {
    return (
      <OnboardingShell
        progress={progress}
        onBack={handleBack}
        title="Microphone is blocked"
        titleAccent="blocked"
        subtitle="Open Settings to grant OpenWhispr access to your microphone."
        ctaLabel="Open Settings"
        onCta={handleOpenSettings}
        secondaryCtaLabel="Continue anyway"
        onSecondaryCta={handleSkip}
      >
        <View className="flex-1 items-center justify-center">
          <View className="h-28 w-28 items-center justify-center rounded-2xl bg-secondarySystemGroupedBackground">
            <SystemIcon name="mic.slash.fill" mdName="MicOff" size={48} color="secondaryLabel" />
          </View>
        </View>
      </OnboardingShell>
    );
  }

  if (state === 'unavailable') {
    return (
      <OnboardingShell
        progress={progress}
        onBack={handleBack}
        title="Microphone unavailable"
        subtitle="Audio recording isn't available in this build. You can continue setup."
        ctaLabel="Continue"
        onCta={handleSkip}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

  return (
    <OnboardingShell
      progress={progress}
      onBack={confirmed ? undefined : handleBack}
      title="Allow microphone access"
      titleAccent="microphone"
      subtitle="Needed so OpenWhispr can convert your speech into text in any app and record meeting notes."
      ctaLabel={confirmed ? undefined : 'Continue'}
      ctaDisabled={confirming || confirmed}
      ctaLoading={requesting && !confirmed}
      onCta={confirmed ? undefined : handleAllow}
    >
      {confirmed ? (
        <OnboardingConfirmedView
          title="Microphone enabled"
          subtitle="Ready to listen when you record"
        />
      ) : (
        <View className="flex-1 items-center justify-center gap-5">
          <View className="h-28 w-28 items-center justify-center rounded-3xl border border-separator bg-secondarySystemGroupedBackground">
            <SystemIcon name="mic.fill" mdName="Mic" size={48} color="brand" />
          </View>
          <View className="flex-row items-center gap-1.5 rounded-full bg-quaternarySystemFill px-3.5 py-2">
            <SystemIcon name="lock.fill" mdName="Lock" size={13} color="systemGreen" />
            <Text className="text-[13px] font-medium text-secondaryLabel">
              Only listens while you actively record
            </Text>
          </View>
        </View>
      )}
    </OnboardingShell>
  );
}
