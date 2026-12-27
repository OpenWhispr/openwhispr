import { startAffiliateAttribution } from "../stores/affiliateStore";
import { useEffect, useState, useSyncExternalStore } from "react";
import { authClient, getGracePeriodRemainingMs, isWithinGracePeriod } from "../lib/auth";
import {
  accountScopeHasMandatoryReconciliation,
  accountScopeRequiresPurge,
  accountScopeRequiresReconciliation,
  getAccountScopeRevision,
  getAccountScopeServerRevision,
  isAccountScopeRetryWaiting,
  markAccountScopePurgeRequired,
  reconcileAccountScope,
  requestActiveAccountScope,
  resetAccountScopeRetry,
  scheduleAccountScopeRetry,
  shouldBlockAccountScope,
  shouldReconcileAccountScope,
  subscribeAccountScope,
} from "../lib/authAccountScope";
import {
  assertAuthGenerationCurrent,
  commitValidatedAuthContext,
  getAuthRequestContextServerSnapshot,
  getAuthRequestContextSnapshot,
  getBoundSessionGeneration,
  getOfflineAccount,
  getRejectedSessionGeneration,
  getSessionAnsweredAt,
  getValidatedAuthGeneration,
  invalidateValidatedAuthContext,
  subscribeAuthRequestContext,
} from "../lib/authRequestContext";
import { clearInsightsCache } from "../lib/insightsCache";
import {
  clearOfflineAccountProfile,
  readOfflineAccountProfile,
  writeOfflineAccountProfile,
} from "../lib/offlineAccountProfile";
import logger from "../utils/logger";
import { useSettingsStore } from "../stores/settingsStore";
import { refreshEffectivePolicy, usePolicyStore } from "../stores/policyStore";
import { useEnterpriseIdentityStore } from "../stores/enterpriseIdentityStore";
import { useLeaderboardParticipationStore } from "../stores/leaderboardParticipationStore";

// The offline account whose cached policy and managed config were last loaded.
// Every useAuth consumer presents it, but its caches load once.
let hydratedOfflineAccount: string | null = null;

const useStaticSession = () => ({
  data: null,
  isPending: false,
  error: null,
  refetch: async () => null,
});

async function loadAccountDependencies() {
  const [
    { syncService },
    { invalidateSpaceRoster },
    { resetForAccountChange },
    { useWorkspaceStore },
    { resetForAccountChange: resetChatForAccountChange, prepareChatAccountScope },
  ] = await Promise.all([
    import("../services/SyncService.js"),
    import("../lib/spaceRosterCache"),
    import("../stores/noteStore"),
    import("../stores/workspaceStore"),
    import("../stores/chatTurnStore"),
  ]);

  const resetRendererCaches = () => {
    resetChatForAccountChange();
    clearOfflineAccountProfile();
    invalidateSpaceRoster();
    resetForAccountChange();
    useWorkspaceStore.getState().resetForAccountChange();
  };
  return { syncService, resetRendererCaches, prepareChatAccountScope };
}

async function refreshManagedEnterpriseIdentity(
  accountId: string,
  authGeneration: number
): Promise<void> {
  const {
    refreshManagedEnterpriseIdentity: refresh,
    hydrateCachedWorkspaces,
    useWorkspaceStore,
  } = await import("../stores/workspaceStore");
  // A newly authenticated employee has no active workspace cached yet. Load
  // memberships first so a single SCIM-provisioned Enterprise workspace is
  // selected and its managed provider config resolves without opening Settings.
  if (getValidatedAuthGeneration() === authGeneration) {
    await useWorkspaceStore.getState().refresh();
  } else {
    hydrateCachedWorkspaces(accountId);
  }
  refresh(accountId, authGeneration);
}

export function useAuth() {
  useEffect(startAffiliateAttribution, []);
  const localOnly = useSyncExternalStore(
    (listener) => usePolicyStore.subscribe?.(listener) ?? (() => {}),
    () => usePolicyStore.getState().localOnly === true,
    () => false
  );
  const useSession = authClient?.useSession ?? useStaticSession;
  const { data: ambientSession, isPending, error: sessionError, refetch } = useSession();
  const accountRevision = useSyncExternalStore(
    subscribeAccountScope,
    getAccountScopeRevision,
    getAccountScopeServerRevision
  );
  const authContext = useSyncExternalStore(
    subscribeAuthRequestContext,
    getAuthRequestContextSnapshot,
    getAuthRequestContextServerSnapshot
  );
  const [, setGraceExpiryTick] = useState(0);

  const ambientUser = ambientSession?.user ?? null;
  const ambientUserId = typeof ambientUser?.id === "string" ? ambientUser.id : null;
  // Not gated on sessionError: the binding survives a transient refetch failure
  // and is cleared on its own by a 401 or a credential-generation change.
  const boundGeneration = isPending ? null : getBoundSessionGeneration(ambientUserId);
  const rejectedGeneration = getRejectedSessionGeneration();
  const sessionIsBound = boundGeneration != null;
  const resolvedUserId = sessionIsBound ? ambientUserId : null;
  const rawIsSignedIn = sessionIsBound && Boolean(ambientUser);
  const gracePeriodActive = sessionIsBound && !rawIsSignedIn && isWithinGracePeriod();
  // A bound session whose refetch failed keeps its binding, but only a new
  // answer from the server may validate it again. Better Auth clears
  // sessionError as soon as the next refetch starts, so this is the signal.
  const sessionRefetchFailed =
    sessionIsBound && authContext.refetchFailedGeneration === boundGeneration;
  const sessionResolutionFailed =
    Boolean(sessionError) || (!isPending && !sessionIsBound) || sessionRefetchFailed;
  const requiresReconciliation = sessionIsBound
    ? accountScopeRequiresReconciliation(resolvedUserId)
    : true;
  const cloudContextReady = !rawIsSignedIn || getValidatedAuthGeneration() === boundGeneration;
  const accountScopeBlocked =
    isPending ||
    shouldBlockAccountScope(
      isPending,
      gracePeriodActive,
      rawIsSignedIn,
      requiresReconciliation,
      accountScopeHasMandatoryReconciliation(),
      sessionResolutionFailed
    ) ||
    !cloudContextReady;
  // A reconciled session whose refetch failed transiently keeps its binding but
  // loses its validated lease. Keep presenting it (read-only) instead of
  // flashing to guest until reconciliation validates the next server answer.
  const transientlyAuthenticated =
    !cloudContextReady && !requiresReconciliation && !accountScopeHasMandatoryReconciliation();
  const accountScopePresentable = !accountScopeBlocked || transientlyAuthenticated;
  // With no session answer (an offline launch, or the auth server down), main's
  // binding vouches for the bearer on disk, so the last validated account is
  // presented read-only, and kept once the server answers until reconciliation
  // validates the session. Nothing validates the generation meanwhile, so sync
  // and cloud API calls stay fenced. Not gated on isPending: Better Auth sets
  // it for every refetch while it holds no session.
  const offlineCandidate = sessionIsBound && accountScopePresentable ? null : getOfflineAccount();
  const offlineProfile =
    offlineCandidate && !accountScopeRequiresReconciliation(offlineCandidate.userId)
      ? readOfflineAccountProfile(offlineCandidate.userId)
      : null;
  const offlineAccount =
    offlineCandidate && offlineProfile ? { ...offlineCandidate, profile: offlineProfile } : null;
  const offlineUserId = offlineAccount?.userId ?? null;
  const offlineGeneration = offlineAccount?.generation ?? null;
  const isSignedIn = (rawIsSignedIn && accountScopePresentable) || offlineAccount != null;
  const validatedUser = rawIsSignedIn && cloudContextReady ? ambientUser : null;
  // Loaded means the session settled: fully validated, or failed/signed-out
  // (presented as a guest). Resolution failure must not hold windows hostage —
  // dictation works without an account, and sync stays fenced by
  // hasValidatedAuthContext either way.
  const isLoaded = isSignedIn || (!isPending && (sessionResolutionFailed || !accountScopeBlocked));

  useEffect(() => {
    if (!gracePeriodActive) return;
    const remaining = getGracePeriodRemainingMs();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setGraceExpiryTick((value) => value + 1), remaining + 10);
    return () => window.clearTimeout(timer);
  }, [gracePeriodActive]);

  // Saved when a session validates, stamped with the server's last answer (a
  // reconciliation retry is no new answer), so its age bounds how long an
  // offline device keeps presenting an account the server may have revoked.
  // Later answers refresh it in authRequestContext.
  useEffect(() => {
    const answeredAt = getSessionAnsweredAt();
    if (validatedUser && answeredAt != null) writeOfflineAccountProfile(validatedUser, answeredAt);
  }, [validatedUser]);

  useEffect(() => {
    if (localOnly || !offlineUserId || offlineGeneration == null) return;
    const key = `${offlineUserId}:${offlineGeneration}`;
    if (hydratedOfflineAccount === key) return;
    hydratedOfflineAccount = key;
    // Main serves both from its caches for this account and credential.
    void refreshEffectivePolicy();
    void refreshManagedEnterpriseIdentity(offlineUserId, offlineGeneration);
  }, [localOnly, offlineUserId, offlineGeneration]);

  useEffect(() => {
    if (localOnly || !sessionResolutionFailed || !resolvedUserId || boundGeneration == null) return;
    void refreshEffectivePolicy();
    void refreshManagedEnterpriseIdentity(resolvedUserId, boundGeneration);
  }, [localOnly, boundGeneration, resolvedUserId, sessionResolutionFailed]);

  useEffect(() => {
    const scopeGeneration = rejectedGeneration ?? boundGeneration;
    if (
      localOnly ||
      scopeGeneration == null ||
      (rejectedGeneration == null &&
        !shouldReconcileAccountScope(
          isPending,
          gracePeriodActive,
          rawIsSignedIn,
          sessionResolutionFailed
        ))
    ) {
      return;
    }
    const retryKey = `${scopeGeneration}:${resolvedUserId ?? "signed-out"}`;
    if (isAccountScopeRetryWaiting(retryKey)) return;

    // A later session verdict can replace this one without rotating the bearer.
    const isCurrent = () =>
      rejectedGeneration != null
        ? getRejectedSessionGeneration() === scopeGeneration
        : getBoundSessionGeneration(resolvedUserId) === scopeGeneration;
    let cancelled = false;
    const run = async () => {
      const { syncService, resetRendererCaches, prepareChatAccountScope } =
        await loadAccountDependencies();
      if (!isCurrent()) return;
      prepareChatAccountScope(resolvedUserId);
      const scopeResult = await requestActiveAccountScope(resolvedUserId, scopeGeneration);
      if (!isCurrent()) return;
      if (!scopeResult?.success) {
        throw new Error(scopeResult?.error ?? "Could not establish the local account scope");
      }
      // A 401 ends local ownership. Leave team caches and their account marker
      // intact until sign-out or a confirmed account replacement.
      if (rejectedGeneration != null) {
        resetAccountScopeRetry(retryKey);
        return;
      }
      const purgeCachedTeamContent = async () => {
        resetRendererCaches();
        await syncService.purgeTeamSpacesForSignOut();
        resetRendererCaches();
      };
      const verifyCachedTeamContent = async () => {
        const purged = await syncService.verifyTeamSpacesForAccount(boundGeneration);
        if (purged > 0) resetRendererCaches();
      };

      if (accountScopeRequiresPurge(resolvedUserId)) {
        markAccountScopePurgeRequired();
        useSettingsStore.getState().setInsightsSyncEnabled(false);
        localStorage.removeItem("annotateTargetByContext");
        localStorage.removeItem("annotateLastTargetId");
        useSettingsStore.setState?.({ annotateTargetByContext: {}, annotateLastTargetId: "" });
        // The departing account's leaderboard answer must not outlive it, and a
        // read still in flight for it must not land on the next one. The opt-out
        // this device is still holding for that account is kept: it is queued in
        // storage against that user id and is delivered whenever it signs back in.
        useLeaderboardParticipationStore.getState().reset();
        clearInsightsCache();
      }
      if (accountScopeRequiresReconciliation(resolvedUserId)) {
        // This legacy marker drives every already-running SyncService window;
        // its generation gate provides the immediate fence.
        useSettingsStore.getState().setIsSignedIn(false);
        void refreshEffectivePolicy();
      }

      await reconcileAccountScope(resolvedUserId, {
        purge: purgeCachedTeamContent,
        verify: verifyCachedTeamContent,
      });
      if (!isCurrent()) return;

      if (resolvedUserId) {
        await assertAuthGenerationCurrent(boundGeneration);
        if (!commitValidatedAuthContext(boundGeneration, resolvedUserId)) {
          throw new Error("Resolved session no longer matches the active credential");
        }
        if (!cancelled) {
          logger.debug("Auth state sync", { isSignedIn: true, userId: resolvedUserId }, "auth");
          // The app sign-in milestone, anchored by the server to this validation.
          void window.electronAPI?.recordProductEventAppSession?.({
            accountId: resolvedUserId,
            authGeneration: boundGeneration,
          });
          useSettingsStore.getState().setIsSignedIn(true);
          void refreshEffectivePolicy();
          void refreshManagedEnterpriseIdentity(resolvedUserId, boundGeneration);
        }
      } else {
        invalidateValidatedAuthContext();
        if (!cancelled) {
          useSettingsStore.getState().setIsSignedIn(false);
          void refreshEffectivePolicy();
          useEnterpriseIdentityStore.getState().clear();
        }
      }
      resetAccountScopeRetry();
    };

    void run().catch((error) => {
      if (cancelled || !isCurrent()) return;
      invalidateValidatedAuthContext();
      scheduleAccountScopeRetry(retryKey);
      logger.error("Account-scoped content reconciliation failed", { error }, "auth");
      if (transientlyAuthenticated && resolvedUserId) {
        void import("../stores/workspaceStore").then(({ hydrateCachedWorkspaces }) =>
          hydrateCachedWorkspaces(resolvedUserId)
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    localOnly,
    accountRevision,
    authContext.revision,
    boundGeneration,
    rejectedGeneration,
    gracePeriodActive,
    isPending,
    rawIsSignedIn,
    resolvedUserId,
    sessionResolutionFailed,
    transientlyAuthenticated,
  ]);

  return {
    isSignedIn: localOnly ? false : isSignedIn,
    isGracePeriodOnly: gracePeriodActive,
    isLoaded: localOnly || isLoaded,
    session: sessionIsBound && accountScopePresentable ? ambientSession : null,
    user: offlineAccount ? offlineAccount.profile : isSignedIn ? ambientUser : null,
    // Shown without a validated session: account changes and sync are paused.
    isOfflineAccount: offlineAccount != null || transientlyAuthenticated,
    refetch,
  };
}
