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
  | 'get-started'
  | 'welcome'
  | 'microphone'
  | 'keyboard-intro'
  | 'keyboard-switch'
  | 'dictation-email'
  | 'voice-agent'
  | 'tone'
  | 'privacy-mode'
  | 'paywall'
  | 'language'
  | 'private-download'
  | 'notifications'
  | 'create-account'
  | 'tracking-permission'
  | 'graduation';

const KEYBOARD_STEPS: readonly OnboardingStepId[] = [
  'keyboard-intro',
  'keyboard-switch',
  'dictation-email',
  'voice-agent',
  'tone',
];

function isStepAvailable(step: OnboardingStepId): boolean {
  return hasOpenWhisprKeyboard() || !KEYBOARD_STEPS.includes(step);
}

export const STEP_ORDER: readonly OnboardingStepId[] = [
  'get-started',
  'welcome',
  'microphone',
  ...KEYBOARD_STEPS,
  'privacy-mode',
  'paywall',
  'language',
  'private-download',
  'notifications',
  'create-account',
  'tracking-permission',
  'graduation',
];

const UNCOUNTED_STEPS = new Set<OnboardingStepId>([
  'get-started',
  'welcome',
  'paywall',
  'create-account',
  'tracking-permission',
  'graduation',
]);
const BACK_DESTINATIONS: Partial<Record<OnboardingStepId, OnboardingStepId>> = {
  'voice-agent': 'dictation-email',
  tone: 'voice-agent',
  'privacy-mode': 'tone',
  language: 'privacy-mode',
  'private-download': 'language',
};

export function getOnboardingRoute(mode: ProcessingMode | null): OnboardingStepId[] {
  return STEP_ORDER.filter(isStepAvailable).filter((step) =>
    step === 'private-download' ? mode === 'private' : step !== 'paywall',
  );
}

// The optional download shares the language step's number so choosing Local doesn't grow the total.
const COUNTED_STEPS = STEP_ORDER.filter(
  (step) => !UNCOUNTED_STEPS.has(step) && step !== 'private-download',
);

export function getStepProgress(
  stepId: OnboardingStepId,
): { current: number; total: number } | undefined {
  const steps = COUNTED_STEPS.filter(isStepAvailable);
  const index = steps.indexOf(stepId === 'private-download' ? 'language' : stepId);
  return index < 0 ? undefined : { current: index + 1, total: steps.length };
}

const PAYWALL_NEXT_STEPS = ['language', 'notifications', 'create-account'] as const;
export type PaywallNextStep = (typeof PAYWALL_NEXT_STEPS)[number];

function isPaywallNextStep(step: string | undefined): step is PaywallNextStep {
  return (PAYWALL_NEXT_STEPS as readonly (string | undefined)[]).includes(step);
}

// Main ran privacy-mode → language → [private-download] → notifications → graduation → paywall →
// create-account → tracking-permission, and logged the tutorial and offered the paywall only after
// graduation. Installs that update partway resume on the new route still owed both.
const LEGACY_POST_CHOICE_STEPS: readonly OnboardingStepId[] = [
  'language',
  'private-download',
  'notifications',
  'graduation',
  'paywall',
  'create-account',
  'tracking-permission',
];

function resumeLegacyChoice(
  step: OnboardingStepId,
  mode: ProcessingMode,
): Pick<
  OnboardingStore,
  'currentStep' | 'paywallHandled' | 'paywallNextStep' | 'tutorialCompleted'
> {
  const tutorialCompleted =
    step === 'paywall' || step === 'create-account' || step === 'tracking-permission';
  const paywallHandled = tutorialCompleted && step !== 'paywall';
  const resume = step === 'graduation' || step === 'paywall' ? 'create-account' : step;
  if (mode === 'cloud' && !paywallHandled && isPaywallNextStep(resume)) {
    return { currentStep: 'paywall', paywallNextStep: resume, paywallHandled, tutorialCompleted };
  }
  return { currentStep: resume, paywallNextStep: 'language', paywallHandled, tutorialCompleted };
}

interface OnboardingStore {
  hydrated: boolean;
  finished: boolean;
  transitioning: boolean;
  currentStep: OnboardingStepId;
  selectedMode: ProcessingMode | null;
  paywallHandled: boolean;
  paywallNextStep: PaywallNextStep;
  tutorialCompleted: boolean;
  // Set by Reset onboarding: steps that skip themselves when setup is already done show instead.
  replaying: boolean;
  keyboardInstalled: boolean;
  trackingAuthorizationRequestAttempted: boolean;
  permissionsGranted: { microphone: boolean; notifications: boolean };
  hydrate: () => Promise<void>;
  goToStep: (step: OnboardingStepId) => Promise<void>;
  goNext: (from: OnboardingStepId) => Promise<void>;
  goBack: (from: OnboardingStepId) => Promise<void>;
  chooseMode: (mode: ProcessingMode, from: 'privacy-mode' | 'private-download') => Promise<void>;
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
    paywallNextStep: state.paywallNextStep,
    tutorialCompleted: state.tutorialCompleted,
    replaying: state.replaying,
    keyboardInstalled: state.keyboardInstalled,
    permissionsGranted: state.permissionsGranted,
  };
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
    paywallNextStep: 'language',
    tutorialCompleted: false,
    replaying: false,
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
      // The security screen was folded into welcome; resume there rather than restarting setup.
      const savedStep = progress.step === 'security-first' ? 'welcome' : progress.step;
      let step = STEP_ORDER.includes(savedStep as OnboardingStepId)
        ? (savedStep as OnboardingStepId)
        : FIRST_ONBOARDING_STEP;
      const legacy = (progress.version ?? 1) < 2;
      // Version 2 used this identifier for the combined agent/tone preview.
      if (progress.version === 2 && step === 'voice-agent') step = 'tone';
      if (!isStepAvailable(step)) step = 'privacy-mode';
      const resumed = {
        hydrated: true,
        finished: false,
        currentStep: step,
        selectedMode: progress.selectedMode ?? null,
        paywallHandled: progress.paywallHandled === true,
        paywallNextStep: isPaywallNextStep(progress.paywallNextStep)
          ? progress.paywallNextStep
          : 'language',
        tutorialCompleted: progress.tutorialCompleted === true,
        replaying: progress.replaying === true,
        keyboardInstalled: progress.keyboardInstalled,
        trackingAuthorizationRequestAttempted,
        permissionsGranted: progress.permissionsGranted,
      };
      if (legacy && LEGACY_POST_CHOICE_STEPS.includes(step)) {
        if (!useConfigStore.getState().config) await useConfigStore.getState().loadConfig();
        const mode =
          step === 'private-download'
            ? 'private'
            : (useConfigStore.getState().config?.defaultMode ?? 'cloud');
        set({ ...resumed, selectedMode: mode, ...resumeLegacyChoice(step, mode) });
        return;
      }
      set(resumed);
    },

    goToStep: async (step) => transition(get().currentStep, { currentStep: step }),

    goNext: async (from) => {
      const state = get();
      if (state.currentStep !== from || state.transitioning) return;
      const route = getOnboardingRoute(state.selectedMode);
      const next = from === 'paywall' ? state.paywallNextStep : route[route.indexOf(from) + 1];
      if (!next || from === 'graduation') return;
      // Legacy installs can resume past the tone preview, so leaving it or any later step counts.
      const completesTutorial =
        !state.tutorialCompleted &&
        (next === 'privacy-mode' || STEP_ORDER.indexOf(from) >= STEP_ORDER.indexOf('tone'));
      await transition(from, {
        currentStep: next,
        paywallHandled: state.paywallHandled || from === 'paywall',
        tutorialCompleted: state.tutorialCompleted || completesTutorial,
      });
      if (completesTutorial) {
        logTutorialCompletion({
          keyboardInstalled: state.keyboardInstalled,
          microphonePermissionGranted: state.permissionsGranted.microphone,
        });
      }
    },

    goBack: async (from) => {
      const previous = BACK_DESTINATIONS[from];
      if (previous) {
        // Microphone auto-advances once granted. Welcome is the last interactive screen
        // before Privacy on platforms without a keyboard tutorial.
        await transition(from, { currentStep: isStepAvailable(previous) ? previous : 'welcome' });
      }
    },

    chooseMode: async (mode, from) => {
      const next = from === 'private-download' ? 'notifications' : 'language';
      await transition(from, {
        selectedMode: mode,
        paywallNextStep: next,
        currentStep: mode === 'cloud' && !get().paywallHandled ? 'paywall' : next,
      });
    },

    setKeyboardInstalled: async (installed) => {
      set({ keyboardInstalled: installed });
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
      if (get().finished || get().currentStep !== 'graduation') return Promise.resolve();
      if (finishInFlight) return finishInFlight;
      finishInFlight = (async (): Promise<void> => {
        try {
          await OnboardingService.completeOnboarding();
          set({ finished: true });
          // The onboarding milestone: only this persisted completion records it,
          // never the tutorial step, a resumed session or hydration.
          recordOnboardingCompleted({
            mode: get().selectedMode,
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
        paywallNextStep: 'language',
        tutorialCompleted: false,
        replaying: true,
        keyboardInstalled: false,
        trackingAuthorizationRequestAttempted: attempted,
        permissionsGranted: { microphone: false, notifications: false },
      });
      // The replay has to outlive the relaunch Reset asks for.
      await OnboardingService.setProgress(snapshot(get()));
    },
  };
});
