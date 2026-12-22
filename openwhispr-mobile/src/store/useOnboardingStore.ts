import { create } from 'zustand';
import {
  FIRST_ONBOARDING_STEP,
  ONBOARDING_VERSION,
  OnboardingService,
  type OnboardingProgress,
} from '@/utils/onboarding';
import { hasOpenWhisprKeyboard } from '@/lib/keyboardPlatform';
import { logTutorialCompletion } from '@/lib/appsflyer';
import { recordOnboardingCompleted } from '@/lib/productEvents';
import { useConfigStore } from './useConfigStore';
import type { ProcessingMode } from '@/types';

export type OnboardingStepId =
  | 'welcome'
  | 'microphone'
  | 'keyboard-intro'
  | 'keyboard-switch'
  | 'voice-agent'
  | 'language'
  | 'privacy-mode'
  | 'private-download'
  | 'create-account'
  | 'tracking-permission'
  | 'paywall';

const KEYBOARD_STEPS: readonly OnboardingStepId[] = [
  'keyboard-intro',
  'keyboard-switch',
  'voice-agent',
];

function isStepAvailable(step: OnboardingStepId): boolean {
  return hasOpenWhisprKeyboard() || !KEYBOARD_STEPS.includes(step);
}

export const STEP_ORDER: readonly OnboardingStepId[] = [
  'welcome',
  'microphone',
  ...KEYBOARD_STEPS,
  'language',
  'privacy-mode',
  'private-download',
  'create-account',
  'tracking-permission',
  'paywall',
];

export interface OnboardingRouteOptions {
  returningUser?: boolean;
  keyboardSkipped?: boolean;
  paywallHandled?: boolean;
}

export function getOnboardingRoute(
  mode: ProcessingMode | null,
  options: OnboardingRouteOptions = {},
): OnboardingStepId[] {
  const { returningUser = false, keyboardSkipped = false, paywallHandled = false } = options;

  if (returningUser) {
    const deviceSteps: OnboardingStepId[] = ['welcome', 'microphone'];
    if (hasOpenWhisprKeyboard() && !keyboardSkipped) {
      deviceSteps.push('keyboard-intro', 'keyboard-switch');
    }
    return deviceSteps;
  }

  return STEP_ORDER.filter(isStepAvailable).filter((step) => {
    if (step === 'keyboard-switch' && keyboardSkipped) return false;
    if (step === 'private-download') return mode === 'private';
    if (step === 'paywall') return mode !== 'private' && !paywallHandled;
    return true;
  });
}

export function getStepProgress(
  stepId: OnboardingStepId,
  override?: { mode?: ProcessingMode | null } & OnboardingRouteOptions,
): { current: number; total: number } | undefined {
  if (stepId === 'welcome') return undefined;
  const state = useOnboardingStore.getState();
  const route = getOnboardingRoute(override?.mode ?? state.selectedMode, {
    returningUser: override?.returningUser ?? state.returningUser,
    keyboardSkipped: override?.keyboardSkipped ?? state.keyboardSkipped,
    paywallHandled: override?.paywallHandled ?? state.paywallHandled,
  });
  const counted = route.filter((step) => step !== 'welcome');
  const index = counted.indexOf(stepId);
  return index < 0 ? undefined : { current: index + 1, total: counted.length };
}

// Maps saved step IDs from v1–v3 installs onto their closest v4 step without replaying setup.
const LEGACY_STEP_MAP: Record<string, OnboardingStepId> = {
  'get-started': 'welcome',
  'security-first': 'welcome',
  'dictation-email': 'keyboard-switch',
  tone: 'language',
  notifications: 'create-account',
  graduation: 'create-account',
};

const LEGACY_POST_CHOICE_STEPS = new Set([
  'language',
  'private-download',
  'notifications',
  'graduation',
  'paywall',
  'create-account',
  'tracking-permission',
]);

interface OnboardingStore {
  hydrated: boolean;
  finished: boolean;
  transitioning: boolean;
  currentStep: OnboardingStepId;
  selectedMode: ProcessingMode | null;
  paywallHandled: boolean;
  tutorialCompleted: boolean;
  // Set by Replay onboarding: recorded in telemetry so replay completions are distinguished.
  replaying: boolean;
  // Returning users who sign in on Welcome fast-track through per-device permissions only.
  returningUser: boolean;
  keyboardSkipped: boolean;
  keyboardInstalled: boolean;
  trackingAuthorizationRequestAttempted: boolean;
  permissionsGranted: { microphone: boolean; notifications: boolean };
  hydrate: () => Promise<void>;
  goToStep: (step: OnboardingStepId) => Promise<void>;
  goNext: (from: OnboardingStepId) => Promise<void>;
  goBack: (from: OnboardingStepId) => Promise<void>;
  chooseMode: (mode: ProcessingMode, from: 'privacy-mode' | 'private-download') => Promise<void>;
  startReturningUserFastTrack: () => Promise<void>;
  skipKeyboardSetup: (from: 'keyboard-intro' | 'keyboard-switch') => Promise<void>;
  setKeyboardInstalled: (installed: boolean) => Promise<void>;
  markTrackingAuthorizationRequestAttempted: () => Promise<void>;
  setPermissionGranted: (
    key: keyof OnboardingProgress['permissionsGranted'],
    granted: boolean,
  ) => Promise<void>;
  finish: () => Promise<void>;
  reset: () => Promise<void>;
}

function snapshot(state: OnboardingStore): OnboardingProgress {
  return {
    version: ONBOARDING_VERSION,
    step: state.currentStep,
    selectedMode: state.selectedMode,
    paywallHandled: state.paywallHandled,
    tutorialCompleted: state.tutorialCompleted,
    replaying: state.replaying,
    returningUser: state.returningUser,
    keyboardSkipped: state.keyboardSkipped,
    keyboardInstalled: state.keyboardInstalled,
    permissionsGranted: state.permissionsGranted,
  };
}

function isTerminalStep(state: OnboardingStore): boolean {
  const route = getOnboardingRoute(state.selectedMode, {
    returningUser: state.returningUser,
    keyboardSkipped: state.keyboardSkipped,
    paywallHandled: state.paywallHandled,
  });
  return route.length > 0 && route[route.length - 1] === state.currentStep;
}

/**
 * Steps that auto-advance on mount when already satisfied would boomerang the user right back
 * forward if goBack landed on them. Skip over them cleanly (including during replay).
 */
function shouldSkipOnBack(step: OnboardingStepId, state: OnboardingStore): boolean {
  if (step === 'microphone' && state.permissionsGranted.microphone) return true;
  if (step === 'keyboard-intro' && state.keyboardInstalled) return true;
  return false;
}

let finishInFlight: Promise<void> | null = null;

export const useOnboardingStore = create<OnboardingStore>((set, get) => {
  const transition = async (
    from: OnboardingStepId,
    updates: Partial<OnboardingStore>,
  ): Promise<void> => {
    if (get().currentStep !== from || get().transitioning || get().finished) return;
    set({ transitioning: true });
    try {
      await OnboardingService.setProgress(snapshot({ ...get(), ...updates }));
      set(updates);
    } finally {
      set({ transitioning: false });
    }
  };

  return {
    hydrated: false,
    finished: false,
    transitioning: false,
    currentStep: FIRST_ONBOARDING_STEP,
    selectedMode: null,
    paywallHandled: false,
    tutorialCompleted: false,
    replaying: false,
    returningUser: false,
    keyboardSkipped: false,
    keyboardInstalled: false,
    trackingAuthorizationRequestAttempted: false,
    permissionsGranted: { microphone: false, notifications: false },

    hydrate: async () => {
      const [finished, trackingAuthorizationRequestAttempted] = await Promise.all([
        OnboardingService.isOnboardingComplete(),
        OnboardingService.hasAttemptedTrackingAuthorizationRequest(),
      ]);
      if (finished) {
        set({ hydrated: true, finished: true, trackingAuthorizationRequestAttempted });
        return;
      }
      const progress = await OnboardingService.getProgress();
      const rawStep = progress.step;
      const version = progress.version ?? 1;
      const mapped = LEGACY_STEP_MAP[rawStep] ?? rawStep;
      let step: OnboardingStepId = STEP_ORDER.includes(mapped as OnboardingStepId)
        ? (mapped as OnboardingStepId)
        : FIRST_ONBOARDING_STEP;

      let selectedMode = progress.selectedMode ?? null;
      let paywallHandled = progress.paywallHandled === true;
      let tutorialCompleted = progress.tutorialCompleted === true;
      const returningUser = progress.returningUser === true;
      const keyboardSkipped = progress.keyboardSkipped === true;

      if (!isStepAvailable(step)) {
        step = returningUser ? 'microphone' : 'language';
      }

      if (version < 4 && LEGACY_POST_CHOICE_STEPS.has(rawStep)) {
        if (!selectedMode) {
          if (!useConfigStore.getState().config) await useConfigStore.getState().loadConfig();
          selectedMode =
            rawStep === 'private-download'
              ? 'private'
              : (useConfigStore.getState().config?.defaultMode ?? 'cloud');
        }
        // v1/v2 ran paywall after graduation and never wrote paywallHandled.
        if (version < 3 && (rawStep === 'create-account' || rawStep === 'tracking-permission')) {
          paywallHandled = true;
          tutorialCompleted = true;
        }
        // v1/v2/v3 installs mid-paywall still owe create-account & ATT before paywall in v4.
        if (rawStep === 'paywall') {
          if (version < 3) tutorialCompleted = true;
          step = 'create-account';
        }
        // v3 graduation was the final step after create-account & ATT; resume at ATT (which
        // auto-finishes if already attempted) rather than re-asking signup.
        if (version === 3 && rawStep === 'graduation') {
          tutorialCompleted = true;
          step = 'tracking-permission';
        }
      }

      set({
        hydrated: true,
        finished: false,
        currentStep: step,
        selectedMode,
        paywallHandled,
        tutorialCompleted,
        replaying: progress.replaying === true,
        returningUser,
        keyboardSkipped,
        keyboardInstalled: progress.keyboardInstalled,
        trackingAuthorizationRequestAttempted,
        permissionsGranted: progress.permissionsGranted,
      });
    },

    goToStep: async (step) => transition(get().currentStep, { currentStep: step }),

    goNext: async (from) => {
      const state = get();
      if (state.currentStep !== from || state.transitioning || state.finished) return;
      const effectiveKeyboardSkipped = from === 'keyboard-intro' ? false : state.keyboardSkipped;
      const route = getOnboardingRoute(state.selectedMode, {
        returningUser: state.returningUser,
        keyboardSkipped: effectiveKeyboardSkipped,
        paywallHandled: state.paywallHandled,
      });
      const currentIndex = route.indexOf(from);
      const next = currentIndex >= 0 ? route[currentIndex + 1] : undefined;

      // Legacy installs can resume past voice-agent with tutorialCompleted=false; leaving any
      // step from voice-agent onward (or entering language/privacy-mode) still logs the tutorial once.
      const completesTutorial =
        !state.tutorialCompleted &&
        (next === 'language' ||
          next === 'privacy-mode' ||
          STEP_ORDER.indexOf(from) >= STEP_ORDER.indexOf('voice-agent') ||
          (state.returningUser && !next));

      if (!next) {
        set({ transitioning: true });
        try {
          await get().finish();
          if (completesTutorial && !get().tutorialCompleted) {
            set({ tutorialCompleted: true });
            logTutorialCompletion({
              keyboardInstalled: get().keyboardInstalled,
              microphonePermissionGranted: get().permissionsGranted.microphone,
            });
          }
        } finally {
          set({ transitioning: false });
        }
        return;
      }

      await transition(from, {
        currentStep: next,
        paywallHandled: state.paywallHandled || from === 'paywall',
        tutorialCompleted: state.tutorialCompleted || completesTutorial,
        // Advancing normally past keyboard-intro means the user did not defer keyboard setup.
        ...(from === 'keyboard-intro' ? { keyboardSkipped: false } : {}),
      });
      if (completesTutorial) {
        logTutorialCompletion({
          keyboardInstalled: state.keyboardInstalled,
          microphonePermissionGranted: state.permissionsGranted.microphone,
        });
      }
    },

    goBack: async (from) => {
      const state = get();
      if (state.currentStep !== from || state.transitioning || state.finished) return;
      // Returning from voice-agent after skipping keyboard-switch should bring the user back to
      // keyboard-switch (when the keyboard is already installed) instead of collapsing to welcome.
      if (from === 'voice-agent' && state.keyboardSkipped && state.keyboardInstalled) {
        await transition(from, {
          currentStep: 'keyboard-switch',
          keyboardSkipped: false,
        });
        return;
      }
      const route = getOnboardingRoute(state.selectedMode, {
        returningUser: state.returningUser,
        keyboardSkipped: state.keyboardSkipped,
        paywallHandled: state.paywallHandled,
      });
      let index = route.indexOf(from) - 1;
      while (index > 0 && shouldSkipOnBack(route[index], state)) {
        index -= 1;
      }
      if (index < 0) return;
      const previous = route[index];
      await transition(from, {
        currentStep: previous,
        ...(previous === 'welcome' ? { returningUser: false, keyboardSkipped: false } : {}),
        ...(previous === 'keyboard-intro' ? { keyboardSkipped: false } : {}),
      });
    },

    chooseMode: async (mode, from) => {
      const next: OnboardingStepId =
        from === 'privacy-mode' && mode === 'private' ? 'private-download' : 'create-account';
      await transition(from, {
        selectedMode: mode,
        currentStep: next,
      });
    },

    startReturningUserFastTrack: async () => {
      const state = get();
      if (state.currentStep !== 'welcome' || state.transitioning || state.finished) return;
      await transition('welcome', {
        returningUser: true,
        currentStep: 'microphone',
      });
    },

    skipKeyboardSetup: async (from) => {
      const state = get();
      if (state.currentStep !== from || state.transitioning || state.finished) return;
      if (state.returningUser) {
        // Persist completion before mutating in-memory flags so a SecureStore failure leaves
        // the current step intact and retryable.
        set({ transitioning: true });
        try {
          await get().finish();
          set({ keyboardSkipped: true });
          if (!get().tutorialCompleted) {
            set({ tutorialCompleted: true });
            logTutorialCompletion({
              keyboardInstalled: get().keyboardInstalled,
              microphonePermissionGranted: get().permissionsGranted.microphone,
            });
          }
        } finally {
          set({ transitioning: false });
        }
        return;
      }
      await transition(from, {
        keyboardSkipped: true,
        currentStep: 'voice-agent',
      });
    },

    setKeyboardInstalled: async (installed) => {
      set((state) => ({
        keyboardInstalled: installed,
        keyboardSkipped: installed ? false : state.keyboardSkipped,
      }));
      await OnboardingService.setProgress(snapshot(get()));
    },

    markTrackingAuthorizationRequestAttempted: async () => {
      await OnboardingService.markTrackingAuthorizationRequestAttempted();
      set({ trackingAuthorizationRequestAttempted: true });
    },

    setPermissionGranted: async (key, granted) => {
      set((state) => ({ permissionsGranted: { ...state.permissionsGranted, [key]: granted } }));
      await OnboardingService.setProgress(snapshot(get()));
    },

    finish: () => {
      const state = get();
      if (state.finished) return Promise.resolve();
      const canFinish =
        isTerminalStep(state) ||
        (state.returningUser &&
          (state.currentStep === 'keyboard-intro' || state.currentStep === 'keyboard-switch'));
      if (!canFinish) return Promise.resolve();
      if (finishInFlight) return finishInFlight;
      finishInFlight = (async (): Promise<void> => {
        try {
          await OnboardingService.completeOnboarding();
          set({ finished: true });
          const effectiveMode =
            get().selectedMode ?? useConfigStore.getState().config?.defaultMode ?? null;
          // The onboarding milestone: only this persisted completion records it,
          // never the tutorial step, a resumed session or hydration.
          recordOnboardingCompleted({
            mode: effectiveMode,
            replay: get().replaying,
            flowVersion: `mobile-onboarding-${ONBOARDING_VERSION}`,
          });
        } finally {
          finishInFlight = null;
        }
      })();
      return finishInFlight;
    },

    reset: async () => {
      await OnboardingService.resetOnboarding();
      const attempted =
        get().trackingAuthorizationRequestAttempted ||
        (await OnboardingService.hasAttemptedTrackingAuthorizationRequest());
      set({
        finished: false,
        transitioning: false,
        currentStep: FIRST_ONBOARDING_STEP,
        selectedMode: null,
        paywallHandled: false,
        tutorialCompleted: false,
        replaying: true,
        returningUser: false,
        keyboardSkipped: false,
        keyboardInstalled: false,
        trackingAuthorizationRequestAttempted: attempted,
        permissionsGranted: { microphone: false, notifications: false },
      });
      // The replay has to outlive the relaunch Reset asks for.
      await OnboardingService.setProgress(snapshot(get()));
    },
  };
});
