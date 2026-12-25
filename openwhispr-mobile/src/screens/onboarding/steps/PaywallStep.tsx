import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { useAuthStore } from '@/store/useAuthStore';
import { useAffiliateStore } from '@/store/useAffiliateStore';
import { loadAffiliateOffer, type AffiliateOffer } from '@/lib/affiliateOffer';
import { getUsageOwnerKey, useUsageStore } from '@/store/useUsageStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import {
  isSuperwallIdentityReadyFor,
  SUPERWALL_IDENTITY_WAIT_MS,
  useSuperwallIdentityStore,
} from '@/store/useSuperwallIdentityStore';
import { useSuperwallGate } from '@/hooks/useSuperwallGate';
import { SUPERWALL_PLACEMENTS } from '@/lib/superwall';
import { Sentry } from '@/lib/sentry';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { getAffiliateClientConfig } from '@/lib/affiliateLink';
import { TrackingPermissionStep } from './TrackingPermissionStep';

const HIGHLIGHTS: { icon: string; mdIcon: LucideIconName; title: string; subtitle: string }[] = [
  {
    icon: 'cloud',
    mdIcon: 'Cloud',
    title: 'Unlimited Cloud dictation',
    subtitle: 'No weekly word limit',
  },
  {
    icon: 'sparkles',
    mdIcon: 'Sparkles',
    title: 'Meeting notes & AI chat',
    subtitle: 'Record, summarize, and ask your notes',
  },
  {
    icon: 'arrow.triangle.2.circlepath',
    mdIcon: 'RefreshCw',
    title: 'Sync across your devices',
    subtitle: 'Shared dictionary, snippets, and history',
  },
];

// A cold launch or fresh sign-up that arrives before the SDK or usage round trip
// has finished waits up to this long, then skips/presents so nothing can stall setup.
export const PAYWALL_READY_GRACE_MS = SUPERWALL_IDENTITY_WAIT_MS;
// How long Continue stays inert after registering: long enough for the SDK to
// actually present (or report it can't), short enough that a paywall which
// never resolves is still escapable.
export const PAYWALL_ESCAPE_MS = 8_000;

/**
 * Presents the Superwall paywall, then finishes setup whether or not anything
 * was purchased. This screen is only a backdrop — Superwall's own paywall is
 * the real surface — so its job is to never become a dead end.
 */
export function PaywallStep() {
  const { goNext, progress } = useOnboardingStep('paywall');
  const user = useAuthStore((s) => s.user);
  const sessionCookie = useAuthStore((s) => s.sessionCookie);
  const usage = useUsageStore((s) => s.usage);
  const usageOwnerKey = useUsageStore((s) => s.ownerKey);
  const usageLoading = useUsageStore((s) => s.isLoading === true);
  const trackingAttempted = useOnboardingStore((s) => s.trackingAuthorizationRequestAttempted);

  const currentOwnerKey = getUsageOwnerKey();
  const hasCurrentOwnerUsage =
    usage !== null && usageOwnerKey !== null && usageOwnerKey === currentOwnerKey;
  // Usage is only this account's when the store loaded it for the current
  // session; an older account's usage, or none yet, says nothing about the plan.
  const isConfirmedFree = hasCurrentOwnerUsage && !usage.isSubscribed;
  const [usageGraceElapsed, setUsageGraceElapsed] = useState(false);
  // After signing up on CreateAccountStep, SuperwallEntitlementBridge immediately
  // starts loading /api/usage for the new account. Wait briefly for that in-flight
  // load so newly signed-up free users aren't skipped while keeping paid users dark.
  const awaitingUsage = Boolean(
    user && currentOwnerKey && usageLoading && !hasCurrentOwnerUsage && !usageGraceElapsed,
  );

  const { register, state, isConfigured, requiresIdentity } = useSuperwallGate();
  // A purchase before identify(billingUserId) reaches the server with no app
  // user id and can never be attributed, so the paywall waits for the bridge.
  const identityReady = useSuperwallIdentityStore((s) =>
    isSuperwallIdentityReadyFor(s.identifiedBillingUserId, usage?.billingUserId),
  );
  const [identityGraceElapsed, setIdentityGraceElapsed] = useState(false);
  const registerRef = useRef(register);
  useEffect(() => {
    registerRef.current = register;
  }, [register]);
  const hasPresentedRef = useRef(false);
  const hasAdvancedRef = useRef(false);
  const unmountedRef = useRef(false);
  const registrationRef = useRef<AbortController | null>(null);
  const [readyGraceElapsed, setReadyGraceElapsed] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [escapeElapsed, setEscapeElapsed] = useState(false);
  const affiliateEnabled = Boolean(getAffiliateClientConfig());
  const [inboundCreator, setInboundCreator] = useState<boolean | null>(
    affiliateEnabled ? null : false,
  );
  const [consentChecked, setConsentChecked] = useState(false);
  const completeConsent = useCallback(async () => setConsentChecked(true), []);
  // Skip the inline TrackingPermissionStep when ATT was already attempted on the prior step.
  const needsInlineConsent = inboundCreator === true && !trackingAttempted && !consentChecked;
  const consentReady =
    inboundCreator === false || (inboundCreator === true && (trackingAttempted || consentChecked));
  const userId = user?.id;
  useEffect(() => {
    if (!affiliateEnabled) return;
    let active = true;
    (async () => {
      await useAffiliateStore.getState().hydrate();
      await useAffiliateStore.getState().bindSession();
    })()
      .catch(() => {})
      .finally(() => {
        if (active) setInboundCreator(useAffiliateStore.getState().inboundOfferPending);
      });
    return () => {
      active = false;
    };
  }, [affiliateEnabled, userId]);

  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const advance = useCallback(async (): Promise<void> => {
    if (hasAdvancedRef.current) return;
    hasAdvancedRef.current = true;
    hasPresentedRef.current = true;
    registrationRef.current?.abort();
    setAdvanceError(null);
    try {
      await goNext();
    } catch (error) {
      hasAdvancedRef.current = false;
      setAdvanceError(describeOnboardingError(error, 'Could not save progress. Try again.'));
    }
  }, [goNext]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      registrationRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!awaitingUsage) return;
    const timer = setTimeout(() => setUsageGraceElapsed(true), PAYWALL_READY_GRACE_MS);
    return () => clearTimeout(timer);
  }, [awaitingUsage]);

  useEffect(() => {
    if (isConfigured) return;
    const timer = setTimeout(() => setReadyGraceElapsed(true), PAYWALL_READY_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isConfigured]);

  useEffect(() => {
    if (!requiresIdentity || !isConfigured || identityReady) return;
    const timer = setTimeout(() => setIdentityGraceElapsed(true), PAYWALL_READY_GRACE_MS);
    return () => clearTimeout(timer);
  }, [identityReady, isConfigured, requiresIdentity]);

  useEffect(() => {
    if (!presenting) return;
    const timer = setTimeout(() => setEscapeElapsed(true), PAYWALL_ESCAPE_MS);
    return () => clearTimeout(timer);
  }, [presenting]);

  useEffect(() => {
    if (hasPresentedRef.current) return;

    // Wait briefly if usage is actively loading for the just-authenticated account.
    if (awaitingUsage) return;

    if (!user || !isConfirmedFree) {
      hasPresentedRef.current = true;
      setSkipping(true);
      void advance();
      return;
    }

    if (!consentReady) return;

    if (!isConfigured && !readyGraceElapsed) return;
    if (requiresIdentity && isConfigured && !identityReady) {
      if (!identityGraceElapsed) return;
      Sentry.addBreadcrumb({
        category: 'superwall',
        message: 'onboarding paywall skipped: identity not ready',
        level: 'warning',
      });
      hasPresentedRef.current = true;
      setSkipping(true);
      void advance();
      return;
    }
    hasPresentedRef.current = true;
    setPresenting(true);

    const controller = new AbortController();
    registrationRef.current = controller;
    const isCurrent = () =>
      !unmountedRef.current &&
      !hasAdvancedRef.current &&
      !controller.signal.aborted &&
      useAuthStore.getState().user?.id === user.id &&
      useAuthStore.getState().sessionCookie === sessionCookie;
    (async () => {
      let creatorOffer: AffiliateOffer | undefined;
      try {
        if (affiliateEnabled && (await useAffiliateStore.getState().consumeInboundOffer(isCurrent)))
          creatorOffer = (await loadAffiliateOffer(isCurrent)) ?? undefined;
      } catch {
        // Optional referral storage must not skip ordinary purchasing.
      }
      if (!isCurrent()) return;
      const latestUsage = useUsageStore.getState();
      if (
        !latestUsage.usage ||
        !latestUsage.ownerKey ||
        latestUsage.ownerKey !== getUsageOwnerKey() ||
        latestUsage.usage.isSubscribed
      ) {
        setPresenting(false);
        setSkipping(true);
        return;
      }
      await registerRef.current({
        placement: SUPERWALL_PLACEMENTS.onboardingPaywall,
        signal: controller.signal,
        creatorOffer,
      });
    })()
      .catch(() => {})
      .finally(() => {
        if (isCurrent()) void advance();
      });
  }, [
    advance,
    affiliateEnabled,
    awaitingUsage,
    consentReady,
    identityGraceElapsed,
    identityReady,
    isConfigured,
    isConfirmedFree,
    requiresIdentity,
    readyGraceElapsed,
    user,
    sessionCookie,
  ]);

  const ctaDisabled = !advanceError && presenting && state.status === 'idle' && !escapeElapsed;

  const errorNotice = advanceError ? (
    <Text accessibilityRole="alert" className="text-systemRed">
      {advanceError}
    </Text>
  ) : null;

  const showsOffer = presenting || (!skipping && user !== null && isConfirmedFree);
  if (!showsOffer) {
    if (!advanceError) {
      return <View className="flex-1 bg-systemBackground" />;
    }
    return (
      <OnboardingShell title="" titleNode={<View />} ctaLabel="Continue" onCta={advance}>
        {errorNotice}
      </OnboardingShell>
    );
  }

  if (needsInlineConsent && user && isConfirmedFree) {
    return <TrackingPermissionStep onComplete={completeConsent} />;
  }

  return (
    <OnboardingShell
      progress={progress}
      title="Speak without limits."
      titleAccent="limits"
      subtitle="Free includes weekly Cloud dictation. Upgrade to Pro for unlimited dictation, meeting notes, and AI chat."
      ctaLabel="Continue"
      ctaDisabled={ctaDisabled}
      onCta={advance}
    >
      <View className="gap-4 pt-2">
        {errorNotice}
        {HIGHLIGHTS.map((item) => (
          <View key={item.title} className="flex-row items-center gap-3.5">
            <View className="h-10 w-10 items-center justify-center rounded-xl border border-separator bg-secondarySystemGroupedBackground">
              <SystemIcon name={item.icon} mdName={item.mdIcon} size={18} color="brand" />
            </View>
            <View className="flex-1">
              <Text className="text-[15px] font-semibold text-label">{item.title}</Text>
              <Text className="mt-0.5 text-[13px] text-secondaryLabel">{item.subtitle}</Text>
            </View>
          </View>
        ))}
      </View>
    </OnboardingShell>
  );
}
