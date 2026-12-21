import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, View } from 'react-native';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { getExpoAudioModule } from '@/utils/expoAudio';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { AppGroupStorage } from '../../../../modules/app-group-storage/src';

type PermissionState = 'checking' | 'undetermined' | 'granted' | 'denied' | 'unavailable';

type RecordingPermissionStatus = { granted: boolean; canAskAgain: boolean };

export function MicrophoneStep() {
  const { goNext, goBack, progress } = useOnboardingStep('microphone');
  const setPermissionGranted = useOnboardingStore((s) => s.setPermissionGranted);
  const replaying = useOnboardingStore((s) => s.replaying);
  const [state, setState] = useState<PermissionState>('checking');
  const [requesting, setRequesting] = useState(false);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const requestingRef = useRef(false);
  const advancedRef = useRef(false);

  // Marks the permission as granted and moves on, exactly once — guards against
  // the mount check, the AppState re-check, and the request all racing to advance.
  const advance = useCallback(async () => {
    if (advancedRef.current) return;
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
      setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
    }
  }, [goNext, setPermissionGranted]);

  const applyStatus = useCallback(
    async (status: RecordingPermissionStatus) => {
      if (status.granted) {
        if (replaying) {
          setState('granted');
          return;
        }
        await advance();
        return;
      }
      setState(status.canAskAgain ? 'undetermined' : 'denied');
    },
    [advance, replaying],
  );

  // Initial permission check on mount.
  useEffect(() => {
    const audio = getExpoAudioModule();
    if (!audio) {
      setState('unavailable');
      return;
    }
    audio.AudioModule.getRecordingPermissionsAsync()
      .then(applyStatus)
      .catch(() => setState('undetermined'));
  }, [applyStatus]);

  // Re-check whenever the app returns to the foreground so a grant made in
  // Settings advances the flow without the user tapping again. Skipped while our
  // own system prompt is in flight (handled by handleAllow) to avoid a double advance.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' || requestingRef.current) return;
      const audio = getExpoAudioModule();
      if (!audio) return;
      audio.AudioModule.getRecordingPermissionsAsync()
        .then(applyStatus)
        .catch(() => {});
    });
    return () => subscription.remove();
  }, [applyStatus]);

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

      if (result.granted) {
        await advance();
        return;
      }

      await setPermissionGranted('microphone', false);

      if (!result.canAskAgain) {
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
      setRequesting(false);
      requestingRef.current = false;
    }
  }, [advance, goNext, setPermissionGranted]);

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
        onBack={goBack}
        title="Microphone is ready"
        subtitle={advanceError}
        ctaLabel="Retry"
        onCta={advance}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

  // Keep the background quiet while the instant mount check runs so auto-skipping never flashes.
  if (state === 'checking') {
    return <View className="flex-1 bg-systemBackground" />;
  }

  if (state === 'granted') {
    return (
      <OnboardingShell
        progress={progress}
        onBack={goBack}
        title="Microphone is already on."
        titleAccent="already on"
        subtitle="OpenWhispr already has microphone access. Continue to the next step."
        ctaLabel="Continue"
        onCta={advance}
      >
        <View className="flex-1 items-center justify-center">
          <View className="h-28 w-28 items-center justify-center rounded-3xl border border-separator bg-secondarySystemGroupedBackground">
            <SystemIcon name="mic.fill" mdName="Mic" size={48} color="systemGreen" />
          </View>
        </View>
      </OnboardingShell>
    );
  }

  if (state === 'denied') {
    return (
      <OnboardingShell
        progress={progress}
        onBack={goBack}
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
        onBack={goBack}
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
      onBack={goBack}
      title="Allow microphone access"
      titleAccent="microphone"
      subtitle="Needed so OpenWhispr can convert your speech into text in any app and record meeting notes."
      ctaLabel="Continue"
      ctaLoading={requesting}
      onCta={handleAllow}
    >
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
    </OnboardingShell>
  );
}
