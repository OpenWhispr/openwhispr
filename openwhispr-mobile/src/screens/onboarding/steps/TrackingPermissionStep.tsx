import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { ScrollView, View } from 'react-native';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { setAppsFlyerTrackingAuthorizationStatus } from '@/lib/appsflyer';
import { Sentry } from '@/lib/sentry';
import {
  getTrackingAuthorizationStatus,
  requestTrackingAuthorization,
} from '@/lib/trackingTransparency';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { describeOnboardingError } from '@/lib/onboardingErrors';

type ScreenState = 'checking' | 'ready';

export function TrackingPermissionStep({
  onComplete,
}: { onComplete?: () => Promise<void> } = {}): ReactElement {
  const { goNext: advanceStep, progress } = useOnboardingStep('tracking-permission');
  const goNext = onComplete ?? advanceStep;
  const markRequestAttempted = useOnboardingStore(
    (state) => state.markTrackingAuthorizationRequestAttempted,
  );
  const requestAttempted = useOnboardingStore(
    (state) => state.trackingAuthorizationRequestAttempted,
  );
  const [screenState, setScreenState] = useState<ScreenState>('checking');
  const [requesting, setRequesting] = useState(false);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const checkedRef = useRef(false);
  const requestInFlightRef = useRef(false);
  const finishingRef = useRef(false);

  const continueToCompletion = useCallback(async (): Promise<void> => {
    if (finishingRef.current) return;
    finishingRef.current = true;
    setAdvanceError(null);

    try {
      await goNext();
    } catch (error) {
      finishingRef.current = false;
      setAdvanceError(describeOnboardingError(error, 'Could not save progress.'));
    }
  }, [goNext]);

  useEffect(() => {
    if (checkedRef.current) return;
    checkedRef.current = true;

    const checkAuthorization = async (): Promise<void> => {
      try {
        const status = await getTrackingAuthorizationStatus();
        setAppsFlyerTrackingAuthorizationStatus(status);

        if (status !== 'notDetermined' || requestAttempted) {
          await continueToCompletion();
          return;
        }

        setScreenState('ready');
      } catch (error) {
        Sentry.captureException(error);
        await continueToCompletion();
      }
    };

    checkAuthorization().catch((error: unknown): void => {
      Sentry.captureException(error);
    });
  }, [continueToCompletion, requestAttempted]);

  const handleContinue = useCallback(async (): Promise<void> => {
    if (requestInFlightRef.current || finishingRef.current) return;
    requestInFlightRef.current = true;
    setRequesting(true);

    try {
      try {
        // Persist first so a process interruption can never cause a second prompt attempt.
        await markRequestAttempted();
      } catch (error) {
        Sentry.captureException(error);
        await continueToCompletion();
        return;
      }

      try {
        const status = await requestTrackingAuthorization();
        setAppsFlyerTrackingAuthorizationStatus(status);
      } catch (error) {
        Sentry.captureException(error);
      }

      await continueToCompletion();
    } finally {
      requestInFlightRef.current = false;
      setRequesting(false);
    }
  }, [continueToCompletion, markRequestAttempted]);

  if (advanceError) {
    return (
      <OnboardingShell
        progress={onComplete ? undefined : progress}
        title="Your privacy choice is saved"
        subtitle={advanceError}
        ctaLabel="Retry"
        onCta={continueToCompletion}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

  // Avoid flashing a spinner/disabled button while the instant authorization check resolves.
  if (screenState === 'checking') {
    return <View className="flex-1 bg-systemBackground" />;
  }

  return (
    <OnboardingShell
      progress={onComplete ? undefined : progress}
      title="Help us know what brought you here."
      titleAccent="brought you here"
      subtitle="Allowing install attribution helps us credit the creators and channels that introduced you to OpenWhispr."
      ctaLabel="Continue"
      ctaLoading={requesting}
      onCta={handleContinue}
    >
      <ScrollView
        className="flex-1"
        contentContainerClassName="flex-grow justify-center gap-4 pb-4"
        showsVerticalScrollIndicator={false}
      >
        <View className="flex-row gap-3 rounded-2xl border border-separator bg-secondarySystemGroupedBackground p-4">
          <View className="h-9 w-9 items-center justify-center rounded-xl bg-systemGreen/15">
            <SystemIcon name="lock.fill" mdName="Lock" size={17} color="systemGreen" />
          </View>
          <View className="flex-1">
            <Text className="text-[15px] font-semibold leading-[20px] text-label">
              Your voice &amp; notes are never tracked
            </Text>
            <Text className="mt-1 text-[14px] leading-[19px] text-secondaryLabel">
              Your recordings, transcriptions, notes, and dictation are never used or shared for
              advertising or profiling. Your choice won’t affect your access.
            </Text>
          </View>
        </View>

        <View className="flex-row gap-3 rounded-2xl border border-separator bg-secondarySystemGroupedBackground p-4">
          <View className="h-9 w-9 items-center justify-center rounded-xl bg-primary/10">
            <SystemIcon name="chart.bar.fill" mdName="ChartNoAxesColumn" size={17} color="brand" />
          </View>
          <View className="flex-1">
            <Text className="text-[15px] font-semibold leading-[20px] text-label">
              Credit creators &amp; improve OpenWhispr
            </Text>
            <Text className="mt-1 text-[14px] leading-[19px] text-secondaryLabel">
              Helps us understand which creator links and campaigns bring people to OpenWhispr so we
              can invest more in the product.
            </Text>
          </View>
        </View>
      </ScrollView>
    </OnboardingShell>
  );
}
