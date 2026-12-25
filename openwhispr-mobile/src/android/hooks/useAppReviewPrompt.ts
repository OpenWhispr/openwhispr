import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';
import { getInstallationTimeAsync } from 'expo-application';
import { useEndedSession } from '@/android/auth/endedSession';
import { isAppReviewAvailable, isAppReviewDue, requestAppReview } from '@/android/lib/appReview';
import { isLowOnWords } from '@/android/plan/planState';
import { getProviderPolicy } from '@/android/shared/services/providers/ProviderPolicy';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useTranscriptStore } from '@/android/store/useTranscriptStore';
import { useUsageStore } from '@/android/store/useUsageStore';
import { AndroidDictation, dictationEvents } from '../../../modules/android-dictation/src';

/** Long enough for a link or the bubble to take the person somewhere else first. */
export const REVIEW_PROMPT_DELAY_MS = 2_500;

/** After a request that failed, offline say. The bubble can keep the app's process alive for days. */
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** The bubble opened the app because a dictation needs something, or for its settings. */
const BUBBLE_OPEN_EVENTS = [
  'onOpenResult',
  'onOpenPlans',
  'onOpenSignIn',
  'onOpenModels',
  'onOpenSettings',
] as const;

/**
 * Shows Google Play's rating prompt to engaged users once Home is quiet. `busy` delays it;
 * `interrupted` rules out the rest of this visit to the app, as does calling the returned function.
 */
export function useAppReviewPrompt({
  busy,
  interrupted,
}: {
  busy: boolean;
  interrupted: boolean;
}): () => void {
  const transcripts = useTranscriptStore((state) => state.transcripts);
  // A config that failed to load is the default one, which saving the request would keep.
  const config = useConfigStore((state) => (state.error ? null : state.config));
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const loadUsage = useUsageStore((state) => state.load);

  const [installedAt, setInstalledAt] = useState<number | null>(null);
  // When the app last came to the foreground.
  const [visit, setVisit] = useState(() => Date.now());
  const interruptedNow = useRef(interrupted);
  const visitSkipped = useRef(false);
  const triedAt = useRef(0);

  useEffect(() => {
    const loadInstallDate = async (): Promise<void> => {
      if (await isAppReviewAvailable()) {
        setInstalledAt((await getInstallationTimeAsync()).getTime());
      }
    };
    loadInstallDate().catch(() => undefined);
  }, []);

  const skipVisit = useCallback(() => {
    visitSkipped.current = true;
  }, []);

  useEffect(() => {
    interruptedNow.current = interrupted;
    if (interrupted) skipVisit();
  }, [interrupted, skipVisit]);

  useEffect(() => {
    let wasBackground = AppState.currentState === 'background';
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        wasBackground = true;
        // The file picker and Play's purchase sheet also count as background, so what opened them
        // still rules out the visit they return to.
        visitSkipped.current = interruptedNow.current;
      } else if (state === 'active' && wasBackground) {
        wasBackground = false;
        setVisit(Date.now());
      }
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    Linking.getInitialURL()
      .then((url) => {
        if (url) skipVisit();
      })
      .catch(() => undefined);
    const subscriptions = [
      Linking.addEventListener('url', skipVisit),
      ...BUBBLE_OPEN_EVENTS.map((event) => dictationEvents?.addListener(event, skipVisit)),
    ];
    return () => subscriptions.forEach((subscription) => subscription?.remove());
  }, [skipVisit]);

  const due = useMemo(
    () => isAppReviewDue({ transcripts, config, installedAt, now: visit }),
    [transcripts, config, installedAt, visit],
  );

  const ready = due && !busy;
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const isWanted = (): boolean =>
      !cancelled &&
      Date.now() - triedAt.current > RETRY_AFTER_MS &&
      !visitSkipped.current &&
      !useEndedSession.getState().sheetPending &&
      !AndroidDictation?.getMicrophoneOwner?.() &&
      AppState.currentState === 'active';

    const ask = async (): Promise<void> => {
      if (!isWanted()) return;
      const [policy, { usage }] = await Promise.all([getProviderPolicy(), loadUsage()]);
      if (policy.status !== 'unmanaged' || isLowOnWords(usage) || !isWanted()) return;
      triedAt.current = Date.now();
      await requestAppReview();
      await updateConfig({ appReviewRequestedAt: new Date().toISOString() });
    };
    const timer = setTimeout(() => {
      ask().catch(() => undefined);
    }, REVIEW_PROMPT_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ready, visit, updateConfig, loadUsage]);

  return skipVisit;
}
