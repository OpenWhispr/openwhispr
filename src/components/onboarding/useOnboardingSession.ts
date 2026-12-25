import { useCallback, useEffect, useRef, useState } from "react";
import type { PermissionGuideId } from "../../types/permissionGuide";
import {
  LEGACY_ONBOARDING_STEP_KEY,
  ONBOARDING_SESSION_KEY,
  createOnboardingSession,
  isOnboardingInProgress,
  migrateLegacyOnboardingStep,
  parseOnboardingSession,
  type OnboardingAuthPath,
  type OnboardingSession,
  type OnboardingSetupMode,
  type OnboardingStepId,
} from "./flow";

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

function saveSession(session: OnboardingSession): void {
  localStorage.setItem(ONBOARDING_SESSION_KEY, JSON.stringify(session));
  // AppRouter uses presence of this legacy key to distinguish an OAuth
  // callback from a returning user. Keep it until finalization is atomic.
  localStorage.setItem(LEGACY_ONBOARDING_STEP_KEY, session.currentStepId);
}

export function useOnboardingSession() {
  const [session, setSession] = useState<OnboardingSession>(readInitialSession);
  // A returning user can land here for a moment while their sign-in resolves.
  // Saved progress would keep them here, so a new session is saved only once
  // something in it differs from how it opened, or sign-in starts.
  const [openedWith] = useState(() =>
    isOnboardingInProgress(localStorage) ? null : JSON.stringify(session)
  );
  const startedRef = useRef(openedWith === null);

  useEffect(() => {
    if (!startedRef.current && JSON.stringify(session) === openedWith) return;
    startedRef.current = true;
    saveSession(session);
  }, [openedWith, session]);

  const persistSession = useCallback(() => {
    startedRef.current = true;
    saveSession(session);
  }, [session]);

  const goTo = useCallback((stepId: OnboardingStepId) => {
    setSession((current) => {
      if (current.currentStepId === stepId) return current;
      return {
        ...current,
        currentStepId: stepId,
        history: [...current.history, current.currentStepId],
      };
    });
  }, []);

  const goBack = useCallback(() => {
    setSession((current) => {
      const history = [...current.history];
      const previous = history.pop();
      return previous ? { ...current, currentStepId: previous, history } : current;
    });
  }, []);

  const setAuthPath = useCallback((authPath: OnboardingAuthPath) => {
    setSession((current) => ({ ...current, authPath }));
  }, []);

  const setSetupMode = useCallback((setupMode: OnboardingSetupMode) => {
    setSession((current) => ({ ...current, setupMode }));
  }, []);

  const setSelfHostedRequested = useCallback((selfHostedRequested: boolean) => {
    setSession((current) => ({ ...current, selfHostedRequested }));
  }, []);

  const setScreenContextRequested = useCallback((screenContextRequested: boolean) => {
    setSession((current) => ({ ...current, screenContextRequested }));
  }, []);

  const setPermissionGuide = useCallback((permissionGuide: PermissionGuideId | null) => {
    setSession((current) => ({ ...current, permissionGuide }));
  }, []);

  const clearSession = useCallback(() => {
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
