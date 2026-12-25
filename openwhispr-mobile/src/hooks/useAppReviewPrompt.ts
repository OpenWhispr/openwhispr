import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import {
  isAppReviewAvailable,
  isAppReviewDue,
  requestAppReview,
  wasReviewRequestedRecently,
} from '@/lib/appReview';
import { isCaptureLeaseHeld } from '@/lib/captureLease';
import { isUsageNearLimit } from '@/lib/githubStarNudge';
import { getProviderPolicy } from '@/services/providers/ProviderPolicy';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useTranscriptStore } from '@/store/useTranscriptStore';
import { useUsageStore } from '@/store/useUsageStore';

/** Long enough for a keyboard handoff's deep link to arrive and the keyboard's dictations to import. */
export const REVIEW_PROMPT_DELAY_MS = 2_500;

/**
 * Shows Apple's rating prompt to engaged iOS users once Home is quiet. `busy` delays it;
 * `interrupted` rules out the rest of this visit to the app, as does calling `skipVisit`.
 * `hideStarCard` hides the GitHub star card, so nobody is asked for both at once.
 */
export function useAppReviewPrompt({
  busy,
  interrupted,
}: {
  busy: boolean;
  interrupted: boolean;
}): { hideStarCard: boolean; skipVisit: () => void } {
  const transcripts = useTranscriptStore((state) => state.transcripts);
  const config = useConfigStore((state) => (state.hydrated ? state.config : null));
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const isCloud = useProcessingModeStore((state) => state.activeMode === 'cloud');
  const usage = useUsageStore((state) => state.usage);
  const loadUsage = useUsageStore((state) => state.load);
  const userId = useAuthStore((state) => state.user?.id ?? null);

  const [installedAt, setInstalledAt] = useState<number | null>(null);
  // When the app last came to the foreground.
  const [visit, setVisit] = useState(() => Date.now());
  const interruptedRef = useRef(false);
  const askedRef = useRef(false);

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const loadInstallDate = async (): Promise<void> => {
      // Left unknown when the prompt can't show, so a review is never due and the star card still is.
      if (!(await isAppReviewAvailable())) return;
      setInstalledAt((await Application.getInstallationTimeAsync()).getTime());
    };
    loadInstallDate().catch(() => undefined);
  }, []);

  useEffect(() => {
    let wasBackground = AppState.currentState === 'background';
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        wasBackground = true;
        // Now rather than on return, since the link that reopens the app can arrive before 'active'.
        interruptedRef.current = false;
      } else if (state === 'active' && wasBackground) {
        wasBackground = false;
        setVisit(Date.now());
      }
    });
    return () => subscription.remove();
  }, []);

  const skipVisit = useCallback(() => {
    interruptedRef.current = true;
  }, []);

  useEffect(() => {
    if (interrupted) skipVisit();
  }, [interrupted, visit, skipVisit]);

  // A keyboard handoff can send the user straight back without ever becoming active on Home.
  useEffect(() => {
    Linking.getInitialURL()
      .then((url) => {
        if (url) skipVisit();
      })
      .catch(() => undefined);
    const subscription = Linking.addEventListener('url', skipVisit);
    return () => subscription.remove();
  }, [skipVisit]);

  // As with the star card, signed-in Cloud users wait for their usage to load.
  const usageAllows = !isCloud || (usage ? !isUsageNearLimit(usage) : userId === null);
  const due = useMemo(
    () => usageAllows && isAppReviewDue({ transcripts, config, installedAt, now: visit }),
    [usageAllows, transcripts, config, installedAt, visit],
  );

  const ready = due && !busy;
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const isWanted = (): boolean =>
      !cancelled &&
      !askedRef.current &&
      !interruptedRef.current &&
      !isCaptureLeaseHeld() &&
      AppState.currentState === 'active';

    const ask = async (): Promise<void> => {
      if (!isWanted()) return;
      // Keyboard dictation doesn't refresh usage, so what's loaded can be out of date.
      const [policy, latest] = await Promise.all([getProviderPolicy(), loadUsage()]);
      if (policy.status !== 'unmanaged' || (isCloud && isUsageNearLimit(latest.usage))) return;
      if (!isWanted()) return;
      askedRef.current = true;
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
  }, [ready, visit, userId, isCloud, updateConfig, loadUsage]);

  return { hideStarCard: due || wasReviewRequestedRecently(config, visit), skipVisit };
}
