import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../hooks/useAuth";
import { useLeaderboardParticipation } from "../hooks/useLeaderboardParticipation";
import type { EnableInsightsSyncOptions } from "../hooks/useInsightsSyncOptIn";
import { useSettingsStore } from "../stores/settingsStore";
import { signInWithSSO } from "../lib/auth";
import { getValidatedAuthGeneration } from "../lib/authRequestContext";
import { effectiveLocalHistoryEnabled } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import LeaderboardSection from "./LeaderboardSection";

interface LeaderboardViewProps {
  enableInsightsSync: (options?: EnableInsightsSyncOptions) => Promise<boolean>;
  insightsSyncEnabled: boolean;
  onSignIn: () => void;
  syncAllowedByPolicy: boolean;
}

export default function LeaderboardView({
  enableInsightsSync,
  insightsSyncEnabled,
  onSignIn,
  syncAllowedByPolicy,
}: LeaderboardViewProps) {
  const { t } = useTranslation();
  const { isLoaded: authSettled, isSignedIn, user, isOfflineAccount, refetch } = useAuth();
  const authGeneration = getValidatedAuthGeneration();
  const [oauthProtocolRegistered, setOauthProtocolRegistered] = useState<boolean | null>(null);
  const [ssoStarting, setSsoStarting] = useState(false);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const isExchangingRef = useRef(false);
  const pendingSsoRef = useRef(false);
  const focusTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const personalDataRetentionEnabled = useSettingsStore(
    (settings) => settings.dataRetentionEnabled
  );
  const {
    enabled: participationEnabled,
    error: participationError,
    join: joinParticipation,
    leave: leaveParticipation,
    leavePending: participationLeavePending,
    ready: participationReady,
    refresh: refreshParticipation,
    updating: participationUpdating,
  } = useLeaderboardParticipation();
  const dataRetentionEnabled = usePolicyStore((policyState) =>
    effectiveLocalHistoryEnabled(policyState, personalDataRetentionEnabled)
  );
  useEffect(() => {
    window.electronAPI
      ?.getOAuthProtocolRegistered?.()
      .then(setOauthProtocolRegistered)
      .catch(() => setOauthProtocolRegistered(false));
  }, []);

  // A successful browser callback rotates the validated credential. That both
  // releases the launch guard and gives LeaderboardSection a reason to retry
  // the request that returned SSO_REQUIRED.
  useEffect(() => {
    pendingSsoRef.current = false;
    isExchangingRef.current = false;
    setSsoStarting(false);
    setSsoError(null);
  }, [authGeneration]);

  // Browser auth may end without a callback when the user closes or cancels
  // the flow. Release the launch guard after focus returns so they can retry.
  useEffect(() => {
    if (!ssoStarting) return;

    const handleFocus = () => {
      if (isExchangingRef.current) return;
      if (focusTimeoutRef.current) clearTimeout(focusTimeoutRef.current);
      focusTimeoutRef.current = setTimeout(() => {
        focusTimeoutRef.current = null;
        if (isExchangingRef.current) return;
        setSsoStarting(false);
      }, 1000);
    };

    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      if (focusTimeoutRef.current) {
        clearTimeout(focusTimeoutRef.current);
        focusTimeoutRef.current = null;
      }
    };
  }, [ssoStarting]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onBrowserSignInStatus?.((event) => {
      if (!pendingSsoRef.current && !isExchangingRef.current) return;
      if (event.status === "exchanging") {
        isExchangingRef.current = true;
        if (focusTimeoutRef.current) {
          clearTimeout(focusTimeoutRef.current);
          focusTimeoutRef.current = null;
        }
        setSsoStarting(true);
        return;
      }
      pendingSsoRef.current = false;
      isExchangingRef.current = false;
      if (focusTimeoutRef.current) {
        clearTimeout(focusTimeoutRef.current);
        focusTimeoutRef.current = null;
      }
      setSsoStarting(false);
      if (event.status === "failed") {
        setSsoError(t("auth.sso.failed"));
      }
    });
    return () => {
      pendingSsoRef.current = false;
      isExchangingRef.current = false;
      unsubscribe?.();
    };
  }, [t]);

  const startSsoSignIn = useCallback(async () => {
    const email = user?.email;
    if (!email) {
      onSignIn();
      return;
    }
    if (oauthProtocolRegistered !== true || ssoStarting) return;
    pendingSsoRef.current = true;
    setSsoStarting(true);
    setSsoError(null);
    const { error } = await signInWithSSO(email);
    if (!error) return;
    pendingSsoRef.current = false;
    console.error("Starting leaderboard SSO sign-in failed:", error);
    setSsoError(t("auth.sso.failed"));
    setSsoStarting(false);
  }, [oauthProtocolRegistered, onSignIn, ssoStarting, t, user?.email]);

  const joinLeaderboard = useCallback(async () => {
    if (!insightsSyncEnabled && !(await enableInsightsSync({ confirmWhenEmpty: true })))
      return false;
    return joinParticipation();
  }, [enableInsightsSync, insightsSyncEnabled, joinParticipation]);

  return (
    <>
      <LeaderboardSection
        key={user?.id ?? "guest"}
        accountId={user?.id ?? null}
        authGeneration={authGeneration}
        authSettled={authSettled}
        accountOffline={isOfflineAccount}
        isSignedIn={isSignedIn}
        participating={isSignedIn && participationEnabled}
        cloudAccessAllowed={syncAllowedByPolicy}
        canJoin={isSignedIn && syncAllowedByPolicy && dataRetentionEnabled}
        participationReady={participationReady}
        participationError={participationError}
        participationUpdating={participationUpdating}
        participationLeavePending={participationLeavePending}
        onJoin={joinLeaderboard}
        onLeave={leaveParticipation}
        onRefreshParticipation={refreshParticipation}
        onSessionRefresh={() => void refetch()}
        onSignIn={onSignIn}
        onSsoSignIn={() => void startSsoSignIn()}
        ssoActionDisabled={ssoStarting || oauthProtocolRegistered !== true}
        ssoRecoveryError={
          oauthProtocolRegistered === false ? t("auth.social.protocolUnavailable") : ssoError
        }
        ssoStarting={ssoStarting}
      />
    </>
  );
}
