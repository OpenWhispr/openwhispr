import { prepareAffiliateCheckout } from "../stores/affiliateStore";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "./useAuth";
import { withSessionRefresh } from "../lib/auth";
import {
  getValidatedAuthGeneration,
  getBoundSessionGeneration,
  getAuthRequestContextSnapshot,
  subscribeAuthRequestContext,
  hasValidatedAuthContext,
} from "../lib/authRequestContext";
import { UNCONFIRMED_SESSION_CODE } from "../lib/billingPortalError";
import type { PlanSwitchPreviewResult } from "../types/electron";
import {
  getUsageState,
  isPastDueUsage,
  loadUsage,
  retryUsage,
  setUsageAccount,
  storeBillingOf,
  subscribeUsage,
  watchForUpgrade,
  type StoreBilling,
  type UsageResponse,
  type UsageState,
} from "../lib/usageStore";

export interface UseUsageResult {
  /** Entitlement is only known when this is `"success"`. Gate billing UI on it. */
  status: UsageState["status"];
  isRefreshing: boolean;
  isRetrying: boolean;
  error: string | null;
  retry: () => Promise<void>;
  refetch: () => Promise<void>;
  /** `null` while the entitlement is unknown — never assume free. */
  hasPaidAccess: boolean | null;
  /**
   * `hasPaidAccess` with the unknown case resolved in the account's favour, for
   * gates where locking out a payer costs more than briefly over-granting
   * (the server stays authoritative).
   */
  hasPaidAccessOptimistic: boolean;
  plan: string;
  subscriptionStatus: string | null;
  isPastDue: boolean;
  wordsUsed: number;
  wordsRemaining: number;
  limit: number;
  isSubscribed: boolean;
  isPersonallySubscribed: boolean;
  /** Set when the plan was bought in the mobile app; manage it in the store, never through Stripe. */
  storeBilling: StoreBilling | null;
  entitledWorkspaceIds: string[];
  isTrial: boolean;
  trialDaysLeft: number | null;
  currentPeriodEnd: string | null;
  billingInterval: "monthly" | "annual" | null;
  isOverLimit: boolean;
  isApproachingLimit: boolean;
  resetAt: string | null;
  /** Any Stripe action — checkout, switch-plan or portal — is in flight; they share one guard. */
  checkoutLoading: boolean;
  openCheckout: (opts?: {
    plan?: "monthly" | "annual";
    tier?: "pro" | "business";
  }) => Promise<{ success: boolean; error?: string; code?: string }>;
  openBillingPortal: (
    onReturn?: () => void,
    signal?: AbortSignal
  ) => Promise<{ success: boolean; error?: string; code?: string }>;
  switchPlan: (opts: {
    plan: "monthly" | "annual";
    tier: "pro" | "business";
  }) => Promise<{ success: boolean; alreadyOnPlan?: boolean; error?: string; code?: string }>;
  previewSwitchPlan: (opts: {
    plan: "monthly" | "annual";
    tier: "pro" | "business";
  }) => Promise<PlanSwitchPreviewResult>;
}

function billingContextCurrent(accountId: string | null, generation: number | null): boolean {
  return Boolean(
    accountId &&
    generation != null &&
    getValidatedAuthGeneration() === generation &&
    getBoundSessionGeneration(accountId) === generation
  );
}

const obsoleteBillingRequest = () => ({
  success: false as const,
  code: "AUTH_CONTEXT_CHANGED",
});

// Main sends billing requests with the stored bearer as is, so only a
// validated session may make them (not one shown offline).
const UNCONFIRMED_SESSION = { success: false, code: UNCONFIRMED_SESSION_CODE } as const;

async function fetchUsageResponse(): Promise<UsageResponse> {
  const cloudUsage = window.electronAPI?.cloudUsage;
  if (!cloudUsage) throw new Error("App not ready");
  return withSessionRefresh(async () => {
    const result = await cloudUsage();
    if (!result.success) {
      const error: Error & { code?: string } = new Error(result.error || "Failed to fetch usage");
      error.code = result.code;
      throw error;
    }
    return result;
  });
}

async function openBillingUrl(
  url: string,
  accountId: string,
  generation: number,
  onReturn?: () => void
): Promise<{ success: boolean; error?: string; code?: string }> {
  // The browser can return before Electron acknowledges the launch, or while
  // the same credential is temporarily offline. Both events outlive Settings.
  let opened = false;
  let returned = false;
  const stopListening = (): void => {
    unsubscribeAuth();
    window.removeEventListener("focus", handleFocus);
  };
  const reconcile = (): void => {
    const context = getAuthRequestContextSnapshot();
    if (
      context.observedGeneration !== generation ||
      context.sessionRejectedGeneration === generation
    ) {
      stopListening();
    } else if (opened && returned && billingContextCurrent(accountId, generation)) {
      stopListening();
      // A cleared usage store will load fresh when that account next mounts.
      if (getUsageState().accountId === accountId)
        void loadUsage(fetchUsageResponse, { force: true });
      onReturn?.();
    }
  };
  const handleFocus = (): void => {
    returned = true;
    reconcile();
  };
  const unsubscribeAuth = subscribeAuthRequestContext(reconcile);
  window.addEventListener("focus", handleFocus, { once: true });
  try {
    const result = await window.electronAPI.openExternal(url, generation);
    if (getAuthRequestContextSnapshot().observedGeneration !== generation)
      return obsoleteBillingRequest();
    opened = result.success;
    if (opened) reconcile();
    return result;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to open billing page",
    };
  } finally {
    if (!opened) stopListening();
  }
}

export function useUsage(): UseUsageResult | null {
  const { isSignedIn, isLoaded, user } = useAuth();
  const snapshot = useSyncExternalStore(subscribeUsage, getUsageState);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const checkoutInFlightRef = useRef(false);

  const accountId = isSignedIn ? (user?.id ?? null) : null;
  const authGeneration = getValidatedAuthGeneration();
  const state = snapshot.accountId === accountId ? snapshot : null;

  useEffect(() => {
    if (!isLoaded) return;
    setUsageAccount(accountId);
  }, [isLoaded, accountId]);

  useEffect(() => {
    if (!isLoaded || !accountId) return;

    void loadUsage(fetchUsageResponse);

    const handleUsageChanged = () => {
      void loadUsage(fetchUsageResponse, { force: true });
    };
    const handleUpgradeSuccess = () => {
      void watchForUpgrade(fetchUsageResponse);
    };
    window.addEventListener("usage-changed", handleUsageChanged);
    window.addEventListener("upgrade-success", handleUpgradeSuccess);
    return () => {
      window.removeEventListener("usage-changed", handleUsageChanged);
      window.removeEventListener("upgrade-success", handleUpgradeSuccess);
    };
  }, [isLoaded, accountId]);

  const refetch = useCallback(() => loadUsage(fetchUsageResponse, { force: true }), []);
  const retry = useCallback(() => retryUsage(fetchUsageResponse), []);

  const openCheckout = useCallback(
    async (opts?: {
      plan?: "monthly" | "annual";
      tier?: "pro" | "business";
    }): Promise<{ success: boolean; error?: string; code?: string }> => {
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
      if (checkoutInFlightRef.current)
        return { success: false, error: "Checkout already in progress" };
      if (!window.electronAPI?.cloudCheckout || !window.electronAPI?.openExternal) {
        return { success: false, error: "App not ready" };
      }
      checkoutInFlightRef.current = true;
      setCheckoutLoading(true);
      try {
        if (!(await prepareAffiliateCheckout()))
          return { success: false, error: "REFERRAL_UNAVAILABLE" };
        if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
        const result = await window.electronAPI.cloudCheckout(opts, authGeneration!);
        if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
        if (result.success && result.url) {
          return await openBillingUrl(result.url, accountId!, authGeneration!);
        }
        return {
          success: false,
          error: result.error || "Failed to start checkout",
          code: result.code,
        };
      } finally {
        checkoutInFlightRef.current = false;
        setCheckoutLoading(false);
      }
    },
    [accountId, authGeneration]
  );

  const openBillingPortal = useCallback(
    async (
      onReturn?: () => void,
      signal?: AbortSignal
    ): Promise<{ success: boolean; error?: string; code?: string }> => {
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (signal?.aborted || !billingContextCurrent(accountId, authGeneration))
        return obsoleteBillingRequest();
      if (checkoutInFlightRef.current) return { success: false, error: "Already loading" };
      if (!window.electronAPI?.cloudBillingPortal || !window.electronAPI?.openExternal) {
        return { success: false, error: "App not ready" };
      }
      checkoutInFlightRef.current = true;
      setCheckoutLoading(true);
      const release = (): void => {
        checkoutInFlightRef.current = false;
        setCheckoutLoading(false);
      };
      signal?.addEventListener("abort", release, { once: true });
      try {
        const result = await window.electronAPI.cloudBillingPortal(authGeneration!);
        if (signal?.aborted || !billingContextCurrent(accountId, authGeneration))
          return obsoleteBillingRequest();
        if (result.success && result.url) {
          return await openBillingUrl(result.url, accountId!, authGeneration!, () => {
            if (!signal?.aborted) onReturn?.();
          });
        }
        return {
          success: false,
          error: result.error || "Failed to open billing portal",
          code: result.code,
        };
      } finally {
        signal?.removeEventListener("abort", release);
        if (!signal?.aborted) release();
      }
    },
    [accountId, authGeneration]
  );

  const switchPlan = useCallback(
    async (opts: {
      plan: "monthly" | "annual";
      tier: "pro" | "business";
    }): Promise<{ success: boolean; alreadyOnPlan?: boolean; error?: string }> => {
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
      if (checkoutInFlightRef.current) return { success: false, error: "Already loading" };
      if (!window.electronAPI?.cloudSwitchPlan) {
        return { success: false, error: "App not ready" };
      }
      checkoutInFlightRef.current = true;
      setCheckoutLoading(true);
      try {
        const result = await window.electronAPI.cloudSwitchPlan(opts, authGeneration!);
        if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
        if (result.success) await refetch();
        return billingContextCurrent(accountId, authGeneration) ? result : obsoleteBillingRequest();
      } finally {
        checkoutInFlightRef.current = false;
        setCheckoutLoading(false);
      }
    },
    [accountId, authGeneration, refetch]
  );

  const previewSwitchPlan = useCallback(
    async (opts: { plan: "monthly" | "annual"; tier: "pro" | "business" }) => {
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (!billingContextCurrent(accountId, authGeneration)) return obsoleteBillingRequest();
      if (!window.electronAPI?.cloudPreviewSwitch) {
        return { success: false as const, error: "App not ready" };
      }
      const result = await window.electronAPI.cloudPreviewSwitch(opts, authGeneration!);
      return billingContextCurrent(accountId, authGeneration) ? result : obsoleteBillingRequest();
    },
    [accountId, authGeneration]
  );

  if (!isSignedIn) return null;

  const data = state?.status === "success" ? state.data : null;
  const wordsUsed = data?.wordsUsed ?? 0;
  const limit = data?.limit ?? 0;
  const isSubscribed = data?.isSubscribed ?? false;
  const isTrial = data?.isTrial ?? false;
  const hasPaidAccess = data ? data.isSubscribed || data.isTrial : null;
  const isOverLimit = Boolean(data) && !isSubscribed && limit > 0 && wordsUsed >= limit;
  const isApproachingLimit =
    Boolean(data) && !isSubscribed && limit > 0 && wordsUsed >= limit * 0.8 && !isOverLimit;

  return {
    status: state?.status ?? "idle",
    isRefreshing: state?.status === "success" && state.isRefreshing,
    isRetrying: state?.status === "error" && state.isRetrying,
    error: state?.status === "error" ? state.error : null,
    retry,
    refetch,
    hasPaidAccess,
    hasPaidAccessOptimistic: hasPaidAccess !== false,
    plan: data?.plan ?? "free",
    subscriptionStatus: data?.subscriptionStatus ?? null,
    isPastDue: data ? isPastDueUsage(data) : false,
    wordsUsed,
    wordsRemaining: data?.wordsRemaining ?? 0,
    limit,
    isSubscribed,
    isPersonallySubscribed: data?.entitlementSources.personal ?? false,
    storeBilling: data ? storeBillingOf(data) : null,
    entitledWorkspaceIds: data?.entitlementSources.workspaceIds ?? [],
    isTrial,
    trialDaysLeft: data?.trialDaysLeft ?? null,
    currentPeriodEnd: data?.currentPeriodEnd ?? null,
    billingInterval: data?.billingInterval ?? null,
    isOverLimit,
    isApproachingLimit,
    resetAt: data?.resetAt ?? null,
    checkoutLoading,
    openCheckout,
    openBillingPortal,
    switchPlan,
    previewSwitchPlan,
  };
}
