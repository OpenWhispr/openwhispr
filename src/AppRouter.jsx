import React, { Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import App from "./App.jsx";
import MeetingNotificationOverlay from "./components/MeetingNotificationOverlay.tsx";
import { PermissionGuideOverlay } from "./components/onboarding/PermissionGuideOverlay";
import ReauthenticationScreen from "./components/ReauthenticationScreen.tsx";
import BackgroundModelDownloadTray from "./components/onboarding/BackgroundModelDownloadTray.tsx";
import { SettingsHost } from "./components/SettingsHost.tsx";
import {
  createOnboardingSession,
  isOnboardingInProgress,
  keepsOnboardingStepThroughPolicyRefetch,
  ONBOARDING_FLOW_VERSION,
  ONBOARDING_SESSION_KEY,
} from "./components/onboarding/flow";
import { useAuth } from "./hooks/useAuth";
import { useControlPanelWindowDrag } from "./hooks/useControlPanelWindowDrag";
import { useTheme } from "./hooks/useTheme";
import { mirrorActiveAccountScope } from "./lib/accountScopeMirror";
import { usePolicyStore } from "./stores/policyStore";
import { useSettingsStore } from "./stores/settingsStore";
import { signOut } from "./lib/auth";
import { Button } from "./components/ui/button";
import { resolveSettledControlPanelWindowMode } from "./utils/controlPanelWindowMode.ts";
import { resolveMacAccessibilityReadiness } from "./utils/macAccessibilityReadiness.ts";
import {
  isAgentWindow,
  isAnnotateWindow,
  isControlPanelWindow,
  isGuideOverlayWindow,
} from "./utils/windowContext.ts";

const isAuthSkipped = () =>
  localStorage.getItem("authenticationSkipped") === "true" ||
  localStorage.getItem("skipAuth") === "true";

const ControlPanel = React.lazy(() => import("./components/ControlPanel.tsx"));
const OnboardingFlow = React.lazy(() => import("./components/OnboardingFlow.tsx"));
const AgentWindow = React.lazy(() => import("./components/agent/AgentWindow.tsx"));
const AnnotateOverlay = React.lazy(() => import("./components/annotate/AnnotateOverlay.tsx"));
const DesktopGuideOverlay = React.lazy(() =>
  import("./components/agent/DesktopGuideOverlay.tsx").then((m) => ({
    default: m.DesktopGuideOverlay,
  }))
);

export default function AppRouter() {
  if (isGuideOverlayWindow()) {
    if (typeof document !== "undefined") {
      document.documentElement.style.background = "transparent";
      document.body.style.background = "transparent";
    }
    return (
      <Suspense fallback={null}>
        <DesktopGuideOverlay />
      </Suspense>
    );
  }
  return <AppRouterShell />;
}

function AppRouterShell() {
  useTheme();
  const { t } = useTranslation();
  const deviceReady = usePolicyStore((state) => state.deviceReady);
  const policyCode = usePolicyStore((state) => state.code);
  const policyStatus = usePolicyStore((state) => state.status);
  const localOnly = usePolicyStore((state) => state.localOnly);
  const workspaceRequired = usePolicyStore((state) => state.workspaceRequired);
  useEffect(() => {
    void usePolicyStore.getState().bootstrap();
  }, []);
  useEffect(() => {
    if (
      deviceReady &&
      isControlPanelWindow() &&
      (policyCode === "DEVICE_POLICY_INVALID" || (localOnly && policyStatus === "error"))
    )
      void window.electronAPI?.setOnboardingWindowMode?.("restore");
  }, [deviceReady, policyCode, localOnly, policyStatus]);
  if (!deviceReady) return <LoadingFallback />;
  if (policyCode === "DEVICE_POLICY_INVALID") {
    return <LoadingFallback message={t("common.devicePolicyInvalid")} error />;
  }
  if (localOnly && policyStatus === "error") {
    return (
      <LoadingFallback
        error
        message={t(
          workspaceRequired ? "common.deviceWorkspaceUnavailable" : "common.managedPolicyConflict"
        )}
        action={
          workspaceRequired ? (
            <Button onClick={() => void signOut()}>{t("common.logout")}</Button>
          ) : undefined
        }
      />
    );
  }
  const params = window.location.search;

  if (params.includes("permission-guide=true")) return <PermissionGuideOverlay />;

  if (params.includes("meeting-notification=true")) {
    return <MeetingNotificationOverlay />;
  }

  // Before MainApp: it reports the onboarding state, which only the dictation
  // window and the control panel may do.
  if (isAgentWindow()) {
    return (
      <Suspense fallback={null}>
        <AgentWindow />
      </Suspense>
    );
  }

  if (isAnnotateWindow()) {
    return (
      <Suspense fallback={null}>
        <AnnotateOverlay />
      </Suspense>
    );
  }

  return <MainApp />;
}

function MainApp() {
  const { isSignedIn, isGracePeriodOnly, isLoaded: authLoaded } = useAuth();
  const policyStatus = usePolicyStore((state) => state.status);
  const localOnly = usePolicyStore((state) => state.localOnly);
  const requireSignIn = usePolicyStore((state) => state.requireSignIn);
  const policyResolved =
    !isSignedIn ||
    policyStatus === "managed" ||
    policyStatus === "unmanaged" ||
    policyStatus === "error";
  const autoSyncReady = authLoaded && policyResolved && !localOnly;

  const [showOnboarding, setShowOnboarding] = useState(false);
  const policyAccountId = usePolicyStore((state) => state.accountId);
  const lastResolvedPolicyAccount = useRef(null);
  useEffect(() => {
    if (policyResolved && isSignedIn) lastResolvedPolicyAccount.current = policyAccountId;
  }, [isSignedIn, policyAccountId, policyResolved]);
  const isWaitingForPolicyStart =
    isSignedIn &&
    !policyResolved &&
    !keepsOnboardingStepThroughPolicyRefetch({
      showOnboarding,
      sessionValue: localStorage.getItem(ONBOARDING_SESSION_KEY),
      policyAccountId,
      lastResolvedAccountId: lastResolvedPolicyAccount.current,
    });
  const [needsReauth, setNeedsReauth] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [postOnboardingSettingsSection, setPostOnboardingSettingsSection] = useState(undefined);
  const [onboardingRestored, setOnboardingRestored] = useState(false);

  const isControlPanel = isControlPanelWindow();
  const isDictationPanel = !isControlPanel;
  // Covers every surface this window hosts: onboarding, reauth, the panel.
  useControlPanelWindowDrag(isControlPanel);

  useEffect(() => {
    // Dictation supplies startup preferences, including on a hidden launch.
    // Opening the control panel can retry a destination that was unavailable.
    const { noteFilesEnabled, noteFilesPath } = useSettingsStore.getState();
    void window.electronAPI?.noteFilesSetEnabled?.(noteFilesEnabled, noteFilesPath || undefined, {
      startup: true,
    });
  }, []);

  useEffect(() => {
    if (isControlPanel) {
      import("./components/ControlPanel.tsx").catch(() => {});

      if (!localStorage.getItem("onboardingCompleted")) {
        import("./components/OnboardingFlow.tsx").catch(() => {});
      }
    }

    // Sync starts only after auth settles, so a new bearer token cannot touch
    // the previous account's rows while validation is still running. A failed
    // (guest/offline) resolution also counts as settled: canSync() then no-ops
    // because no validated auth context exists.
    if (autoSyncReady) {
      import("./services/SyncService.js")
        .then(({ syncService }) => syncService.startAutoSync())
        .catch(() => {});
    }
  }, [autoSyncReady, isControlPanel]);

  useEffect(() => {
    // The dictation window cannot resolve a session (see mirrorActiveAccountScope),
    // so its policy and managed identity follow the main process's account scope.
    if (!isDictationPanel) return;
    return mirrorActiveAccountScope();
  }, [isDictationPanel]);

  // Main keeps its own record of a finished onboarding, for when localStorage
  // lost it. Applied once, never held: Reset app data clears both while this
  // window is still open, and a held copy would write it back.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve(window.electronAPI?.getOnboardingCompletionState?.())
      .catch(() => null)
      .then((saved) => {
        if (cancelled) return;
        if (
          saved?.completed &&
          localStorage.getItem("onboardingCompleted") !== "true" &&
          !isOnboardingInProgress(localStorage)
        ) {
          localStorage.setItem("onboardingCompleted", "true");
          if (saved.authSkipped) {
            localStorage.setItem("authenticationSkipped", "true");
            localStorage.setItem("skipAuth", "true");
          }
        }
        setOnboardingRestored(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!authLoaded || !onboardingRestored) return;

    const onboardingCompleted = localStorage.getItem("onboardingCompleted") === "true";
    const authSkipped = isAuthSkipped();
    const onboardingInProgress = isOnboardingInProgress(localStorage);
    const isReturningUser =
      !onboardingCompleted && isSignedIn && !isGracePeriodOnly && !onboardingInProgress;

    if (isReturningUser) {
      localStorage.setItem("onboardingCompleted", "true");
    }

    const resolved = localStorage.getItem("onboardingCompleted") === "true";

    if (isControlPanel) {
      if (!resolved) {
        // Required sign-in mounts before the flow, but OAuth reloads still need its progress marker.
        if (requireSignIn && !onboardingInProgress) {
          localStorage.setItem(ONBOARDING_SESSION_KEY, JSON.stringify(createOnboardingSession()));
        }
        setShowOnboarding(true);
      } else {
        // Onboarding may be showing already, if the sign-in resolved late.
        setShowOnboarding(false);
        setNeedsReauth(!isSignedIn && !localOnly && (requireSignIn || !authSkipped));
        void window.electronAPI?.markOnboardingCompleted?.({
          authSkipped: !isSignedIn && authSkipped,
        });
      }
    }

    if (isDictationPanel && !resolved) {
      // Keep the dictation overlay hidden during onboarding — OnboardingFlow
      // shows it explicitly when the user reaches the activation step.
      window.electronAPI?.hideWindow?.();
    }

    setIsLoading(false);
  }, [
    authLoaded,
    isControlPanel,
    isDictationPanel,
    isGracePeriodOnly,
    isSignedIn,
    localOnly,
    onboardingRestored,
    requireSignIn,
  ]);

  useEffect(() => {
    if (!isControlPanel || !authLoaded) return;
    // Fast path: a user who already finished onboarding can never enter the
    // compact flow only when their session or guest choice is still valid.
    // Signed-out account users fall through so reauthentication can select the
    // compact window without first flashing restored control-panel dimensions.
    const completed = localStorage.getItem("onboardingCompleted") === "true";
    if (completed && !isOnboardingInProgress(localStorage) && (isSignedIn || isAuthSkipped())) {
      void window.electronAPI?.setOnboardingWindowMode?.("restore");
    }
  }, [authLoaded, isControlPanel, isSignedIn]);

  const settledControlPanelWindowMode = resolveSettledControlPanelWindowMode({
    isControlPanel,
    isLoading,
    isWaitingForPolicyStart,
    showOnboarding,
    needsReauth,
  });

  useEffect(() => {
    if (!settledControlPanelWindowMode) return;
    // The main process waits for this renderer decision before showing the
    // control panel, preventing a fresh install from flashing at 1200×800
    // before its route-appropriate window mode is applied.
    void window.electronAPI?.setOnboardingWindowMode?.(settledControlPanelWindowMode);
  }, [settledControlPanelWindowMode]);

  useEffect(() => {
    if (isLoading || isWaitingForPolicyStart) return;

    const onboardingCompleted = localStorage.getItem("onboardingCompleted") === "true";
    const normalAppVisible =
      onboardingCompleted && (!isControlPanel || (!showOnboarding && !needsReauth));
    // Main starts fail-closed. Only a renderer that has resolved the route and
    // actually committed the normal app may release global hotkeys and popup
    // surfaces; fresh installs and onboarding reloads keep them suppressed.
    void window.electronAPI?.setOnboardingActive?.(!normalAppVisible);
    let cancelled = false;
    void resolveMacAccessibilityReadiness({
      normalAppVisible,
      isControlPanel,
      isSignedIn,
      authSkipped: isAuthSkipped(),
      // The hidden dictation window cannot resolve Better Auth itself. Its
      // persisted main-process scope proves this is a validated returning user.
      readActiveAccountScope: window.electronAPI?.getActiveAccountScope,
    }).then((readiness) => {
      if (!cancelled && readiness) {
        window.electronAPI?.markMacAccessibilityFeaturesReady?.(readiness.expectedAccountScope);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isControlPanel, isLoading, isSignedIn, isWaitingForPolicyStart, needsReauth, showOnboarding]);

  const handleOnboardingComplete = (options) => {
    if (options?.openSettings) {
      setPostOnboardingSettingsSection("transcription");
    }
    setShowOnboarding(false);
    localStorage.setItem("onboardingCompleted", "true");
    void window.electronAPI?.markOnboardingCompleted?.({ authSkipped: isAuthSkipped() });
    // The onboarding milestone: only this real completion records it, never the
    // returning-user assignment above or a resumed session.
    void window.electronAPI?.recordOnboardingCompleted?.({
      setupMode: options?.setupMode ?? null,
      flowVersion: `desktop-onboarding-${ONBOARDING_FLOW_VERSION}`,
    });
  };

  // isLoading clears once the onboarding effect has run, which itself waits
  // for authLoaded — and authLoaded terminates even when the session cannot
  // resolve (guest/offline presents as signed out).
  if (isLoading || isWaitingForPolicyStart) {
    return <LoadingFallback />;
  }

  if (isControlPanel && requireSignIn && !isSignedIn) {
    return <ReauthenticationScreen requiredByDevice onAuthComplete={() => setNeedsReauth(false)} />;
  }

  if (isControlPanel && showOnboarding) {
    return (
      <Suspense fallback={<LoadingFallback />}>
        <OnboardingFlow onComplete={handleOnboardingComplete} />
        <BackgroundModelDownloadTray placement="onboarding" />
      </Suspense>
    );
  }

  if (isControlPanel && needsReauth) {
    return (
      <ReauthenticationScreen
        onContinueWithoutAccount={() => {
          localStorage.setItem("authenticationSkipped", "true");
          localStorage.setItem("skipAuth", "true");
          void window.electronAPI?.markOnboardingCompleted?.({ authSkipped: true });
          setNeedsReauth(false);
        }}
        onAuthComplete={() => setNeedsReauth(false)}
      />
    );
  }

  return isControlPanel ? (
    <Suspense fallback={<LoadingFallback />}>
      <SettingsHost initialSection={postOnboardingSettingsSection}>
        {(settingsNavigation) => <ControlPanel settingsNavigation={settingsNavigation} />}
      </SettingsHost>
      <BackgroundModelDownloadTray />
    </Suspense>
  ) : (
    <App />
  );
}

function LoadingFallback({ message, error = false, action }) {
  const { t } = useTranslation();
  const fallbackMessage = message || t("common.loading");

  return (
    <div className="min-h-screen bg-surface-primary flex items-center justify-center">
      <div className="flex flex-col items-center gap-4 animate-[scale-in_300ms_ease-out]">
        <svg
          viewBox="0 0 1024 1024"
          className="w-12 h-12 drop-shadow-[0_2px_8px_rgba(37,99,235,0.18)] dark:drop-shadow-[0_2px_12px_rgba(100,149,237,0.25)]"
          aria-label="OpenWhispr"
        >
          <rect width="1024" height="1024" rx="241" fill="#2056DF" />
          <circle cx="512" cy="512" r="314" fill="#2056DF" stroke="white" strokeWidth="74" />
          <path d="M512 383V641" stroke="white" strokeWidth="74" strokeLinecap="round" />
          <path d="M627 457V568" stroke="white" strokeWidth="74" strokeLinecap="round" />
          <path d="M397 457V568" stroke="white" strokeWidth="74" strokeLinecap="round" />
        </svg>
        {!error && (
          <div className="w-7 h-7 rounded-full border-[2.5px] border-transparent border-t-brand-solid animate-[spinner-rotate_0.8s_cubic-bezier(0.4,0,0.2,1)_infinite] motion-reduce:animate-none motion-reduce:border-t-text-secondary motion-reduce:opacity-50" />
        )}
        {fallbackMessage && (
          <p className="text-[13px] font-medium text-secondary dark:text-primary/60 tracking-[-0.01em]">
            {fallbackMessage}
          </p>
        )}
        {action}
      </div>
    </div>
  );
}
