import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { PermissionGuideId } from "../../types/permissionGuide";
import {
  LEGACY_ONBOARDING_STEP_KEY,
  ONBOARDING_SESSION_KEY,
  createOnboardingSession,
  migrateLegacyOnboardingStep,
  parseOnboardingSession,
  type OnboardingAuthPath,
  type OnboardingSession,
  type OnboardingSetupMode,
  type OnboardingStepId,
} from "./flow";

function hasPersistedOnboardingSession(): boolean {
  if (typeof window === "undefined") return false;
  return (
    localStorage.getItem(ONBOARDING_SESSION_KEY) !== null ||
    localStorage.getItem(LEGACY_ONBOARDING_STEP_KEY) !== null
  );
}

function readInitialSession(): OnboardingSession {
  if (typeof window === "undefined") return createOnboardingSession();

  const stored = parseOnboardingSession(localStorage.getItem(ONBOARDING_SESSION_KEY));
  if (stored) return stored;

  const session = createOnboardingSession();
  session.currentStepId = migrateLegacyOnboardingStep(
    localStorage.getItem(LEGACY_ONBOARDING_STEP_KEY)
  );
  if (localStorage.getItem("authenticationSkipped") === "true") {
    session.authPath = "guest";
  } else if (session.currentStepId !== "auth") {
    // A legacy save mid-flow means the auth step was already behind the user.
    // Left null, getOnboardingRoute returns ["auth"] and the reconcile clamp
    // overwrites the migrated step before anything can restore it — the one
    // group the legacy map exists for would always restart from scratch.
    session.authPath = "account";
  }
  return session;
}

function writeOnboardingSession(session: OnboardingSession): void {
  localStorage.setItem(ONBOARDING_SESSION_KEY, JSON.stringify(session));
  // AppRouter uses presence of this legacy key to distinguish an OAuth
  // callback from a returning user. Keep it until finalization is atomic.
  localStorage.setItem(LEGACY_ONBOARDING_STEP_KEY, session.currentStepId);
}

export function useOnboardingSession() {
  // Only persist on mount if progress keys already existed (e.g. legacy migration,
  // OAuth reload, or explicit reset). Mounting passively on a transient unauthenticated
  // render must not write progress keys that would permanently trap AppRouter.
  const shouldPersistRef = useRef<boolean>(hasPersistedOnboardingSession());
  const [session, setSessionState] = useState<OnboardingSession>(readInitialSession);
  const sessionRef = useRef<OnboardingSession>(session);
  sessionRef.current = session;

  useEffect(() => {
    if (!shouldPersistRef.current) return;
    writeOnboardingSession(session);
  }, [session]);

  const setSession = useCallback((updater: SetStateAction<OnboardingSession>) => {
    setSessionState((current) => {
      const next = typeof updater === "function" ? updater(current) : updater;
      if (Object.is(next, current)) return current;
      shouldPersistRef.current = true;
      sessionRef.current = next;
      return next;
    });
  }, []);

  const persistSession = useCallback(() => {
    shouldPersistRef.current = true;
    writeOnboardingSession(sessionRef.current);
  }, []);

  const goTo = useCallback(
    (stepId: OnboardingStepId) => {
      setSession((current) => {
        if (current.currentStepId === stepId) return current;
        return {
          ...current,
          currentStepId: stepId,
          history: [...current.history, current.currentStepId],
        };
      });
    },
    [setSession]
  );

  const goBack = useCallback(() => {
    setSession((current) => {
      const history = [...current.history];
      const previous = history.pop();
      return previous ? { ...current, currentStepId: previous, history } : current;
    });
  }, [setSession]);

  const setAuthPath = useCallback(
    (authPath: OnboardingAuthPath) => {
      setSession((current) => (current.authPath === authPath ? current : { ...current, authPath }));
    },
    [setSession]
  );

  const setSetupMode = useCallback(
    (setupMode: OnboardingSetupMode) => {
      setSession((current) =>
        current.setupMode === setupMode ? current : { ...current, setupMode }
      );
    },
    [setSession]
  );

  const setSelfHostedRequested = useCallback(
    (selfHostedRequested: boolean) => {
      setSession((current) =>
        current.selfHostedRequested === selfHostedRequested
          ? current
          : { ...current, selfHostedRequested }
      );
    },
    [setSession]
  );

  const setScreenContextRequested = useCallback(
    (screenContextRequested: boolean) => {
      setSession((current) =>
        current.screenContextRequested === screenContextRequested
          ? current
          : { ...current, screenContextRequested }
      );
    },
    [setSession]
  );

  const setPermissionGuide = useCallback(
    (permissionGuide: PermissionGuideId | null) => {
      setSession((current) =>
        current.permissionGuide === permissionGuide ? current : { ...current, permissionGuide }
      );
    },
    [setSession]
  );

  const clearSession = useCallback(() => {
    shouldPersistRef.current = false;
    localStorage.removeItem(ONBOARDING_SESSION_KEY);
    localStorage.removeItem(LEGACY_ONBOARDING_STEP_KEY);
  }, []);

  return {
    session,
    setSession,
    persistSession,
    goTo,
    goBack,
    setAuthPath,
    setSetupMode,
    setSelfHostedRequested,
    setScreenContextRequested,
    setPermissionGuide,
    clearSession,
  };
}
