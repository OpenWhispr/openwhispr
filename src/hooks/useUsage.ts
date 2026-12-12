import { prepareAffiliateCheckout } from "../stores/affiliateStore";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "./useAuth";
import { withSessionRefresh } from "../lib/auth";
import { getValidatedAuthGeneration, hasValidatedAuthContext } from "../lib/authRequestContext";
import { UNCONFIRMED_SESSION_CODE } from "../lib/billingPortalError";
import {
  getUsageState,
  isPastDueUsage,
  loadUsage,
  retryUsage,
  setUsageAccount,
  storeBillingOf,
  subscribeUsage,
  watchForUpgrade,
  type MeetingUsage,
  type StoreBilling,
  type UsageResponse,
  type UsageState,
  type WorkspaceScope,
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
  /** Cloud meeting transcription this month; `null` while unknown or from an older API. */
  meeting: MeetingUsage | null;
  /**
   * The workspace the plan and limits describe (main asks in the active workspace); `null` when
   * the request named none or the API predates it, and the plan is account-wide.
   */
  workspaceScope: WorkspaceScope | null;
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
  previewSwitchPlan: (opts: { plan: "monthly" | "annual"; tier: "pro" | "business" }) => Promise<{
    success: boolean;
    immediateAmount?: number;
    currency?: string;
    currentPriceAmount?: number;
    currentInterval?: string;
    newPriceAmount?: number;
    newInterval?: string;
    nextBillingDate?: string;
    alreadyOnPlan?: boolean;
    error?: string;
    code?: string;
  }>;
}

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

let checkoutReturnGeneration: number | null = null;
let listenerUsers = 0;
let stopListeners: (() => void) | null = null;

function retainUsageListeners(): () => void {
  if (listenerUsers++ === 0) {
    const handleFocus = () => {
      const generation = checkoutReturnGeneration;
      checkoutReturnGeneration = null;
      if (generation !== null && generation === getValidatedAuthGeneration()) {
        void loadUsage(fetchUsageResponse, { force: true });
      }
    };
    const handleUsageChanged = () => {
      void loadUsage(fetchUsageResponse, { force: true });
    };
    const handleUpgradeSuccess = () => {
      void watchForUpgrade(fetchUsageResponse);
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("usage-changed", handleUsageChanged);
    window.addEventListener("upgrade-success", handleUpgradeSuccess);
    const unsubscribeSyncEvent = window.electronAPI?.onSyncEvent?.(({ name }) => {
      if (name === "usage-changed") handleUsageChanged();
    });
    stopListeners = () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("usage-changed", handleUsageChanged);
      window.removeEventListener("upgrade-success", handleUpgradeSuccess);
      unsubscribeSyncEvent?.();
    };
  }
  return () => {
    if (--listenerUsers === 0) {
      stopListeners?.();
      stopListeners = null;
    }
  };
}

export function useUsage(): UseUsageResult | null {
  const { isSignedIn, isLoaded, user } = useAuth();
  const snapshot = useSyncExternalStore(subscribeUsage, getUsageState);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const checkoutInFlightRef = useRef(false);

  const accountId = isSignedIn ? (user?.id ?? null) : null;
  const state = snapshot.accountId === accountId ? snapshot : null;

  useEffect(() => {
    if (!isLoaded) return;
    setUsageAccount(accountId);
  }, [isLoaded, accountId]);

  useEffect(() => {
    if (!isLoaded || !accountId) return;

    void loadUsage(fetchUsageResponse);
    return retainUsageListeners();
  }, [isLoaded, accountId]);

  const refetch = useCallback(() => loadUsage(fetchUsageResponse, { force: true }), []);
  const retry = useCallback(() => retryUsage(fetchUsageResponse), []);

  const openCheckout = useCallback(
    async (opts?: {
      plan?: "monthly" | "annual";
      tier?: "pro" | "business";
    }): Promise<{ success: boolean; error?: string }> => {
      if (checkoutInFlightRef.current)
        return { success: false, error: "Checkout already in progress" };
      const generation = getValidatedAuthGeneration();
      if (generation == null) return UNCONFIRMED_SESSION;
      if (!window.electronAPI?.cloudCheckout || !window.electronAPI?.openExternal) {
        return { success: false, error: "App not ready" };
      }
      checkoutInFlightRef.current = true;
      setCheckoutLoading(true);
      try {
        if (!(await prepareAffiliateCheckout()))
          return { success: false, error: "REFERRAL_UNAVAILABLE" };
        if (generation !== getValidatedAuthGeneration()) return UNCONFIRMED_SESSION;
        const result = await window.electronAPI.cloudCheckout(opts, generation);
        if (generation !== getValidatedAuthGeneration()) return UNCONFIRMED_SESSION;
        if (result.success && result.url) {
          checkoutReturnGeneration = generation;
          await window.electronAPI.openExternal(result.url);
          return { success: true };
        }
        return { success: false, error: result.error || "Failed to start checkout" };
      } finally {
        checkoutInFlightRef.current = false;
        setCheckoutLoading(false);
      }
    },
    []
  );

  const openBillingPortal = useCallback(
    async (
      onReturn?: () => void,
      signal?: AbortSignal
    ): Promise<{
      success: boolean;
      error?: string;
      code?: string;
    }> => {
      if (checkoutInFlightRef.current) return { success: false, error: "Already loading" };
      const generation = getValidatedAuthGeneration();
      if (generation == null || signal?.aborted) return UNCONFIRMED_SESSION;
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
        const result = await window.electronAPI.cloudBillingPortal(generation);
        if (signal?.aborted || generation !== getValidatedAuthGeneration())
          return UNCONFIRMED_SESSION;
        if (result.success && result.url) {
          // The browser visit outlives Settings. Refresh the signed-in account on
          // return even if the original view and its summary have gone away.
          const handleReturn = (): void => {
            if (generation !== getValidatedAuthGeneration()) return;
            void loadUsage(fetchUsageResponse, { force: true });
            if (!signal?.aborted) onReturn?.();
          };
          window.addEventListener("focus", handleReturn, { once: true });
          try {
            const opened = await window.electronAPI.openExternal(result.url);
            if (opened?.success === false) {
              throw new Error(opened.error || "Failed to open billing portal");
            }
            return { success: true };
          } catch (error) {
            window.removeEventListener("focus", handleReturn);
            return {
              success: false,
              error: error instanceof Error ? error.message : "Failed to open billing portal",
            };
          }
        }
        return {
          success: false,
          error: result.error || "Failed to open billing portal",
          code: result.code,
        };
      } finally {
        signal?.removeEventListener("abort", release);
        // An aborted visit already released the lock. A new visit may now own it.
        if (!signal?.aborted) release();
      }
    },
    []
  );

  const switchPlan = useCallback(
    async (opts: {
      plan: "monthly" | "annual";
      tier: "pro" | "business";
    }): Promise<{ success: boolean; alreadyOnPlan?: boolean; error?: string }> => {
      if (checkoutInFlightRef.current) return { success: false, error: "Already loading" };
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (!window.electronAPI?.cloudSwitchPlan) {
        return { success: false, error: "App not ready" };
      }
      checkoutInFlightRef.current = true;
      setCheckoutLoading(true);
      try {
        const result = await window.electronAPI.cloudSwitchPlan(opts);
        if (result.success) await refetch();
        return result;
      } finally {
        checkoutInFlightRef.current = false;
        setCheckoutLoading(false);
      }
    },
    [refetch]
  );

  const previewSwitchPlan = useCallback(
    async (opts: { plan: "monthly" | "annual"; tier: "pro" | "business" }) => {
      if (!hasValidatedAuthContext()) return UNCONFIRMED_SESSION;
      if (!window.electronAPI?.cloudPreviewSwitch) {
        return { success: false as const, error: "App not ready" };
      }
      return window.electronAPI.cloudPreviewSwitch(opts);
    },
    []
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
    meeting: data?.meeting ?? null,
    workspaceScope: data?.workspaceScope ?? null,
    checkoutLoading,
    openCheckout,
    openBillingPortal,
    switchPlan,
    previewSwitchPlan,
  };
}
