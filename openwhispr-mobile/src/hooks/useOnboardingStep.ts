import { useCallback } from 'react';
import {
  getStepProgress,
  useOnboardingStore,
  type OnboardingStepId,
} from '@/store/useOnboardingStore';

export function useOnboardingStep(step: OnboardingStepId): {
  goNext: () => Promise<void>;
  goBack: () => Promise<void>;
  progress: ReturnType<typeof getStepProgress>;
} {
  const next = useOnboardingStore((state) => state.goNext);
  const back = useOnboardingStore((state) => state.goBack);
  const selectedMode = useOnboardingStore((state) => state.selectedMode);
  const returningUser = useOnboardingStore((state) => state.returningUser);
  const keyboardSkipped = useOnboardingStore((state) => state.keyboardSkipped);
  const paywallHandled = useOnboardingStore((state) => state.paywallHandled);

  return {
    goNext: useCallback(() => next(step), [next, step]),
    goBack: useCallback(() => back(step), [back, step]),
    progress: getStepProgress(step, {
      mode: selectedMode,
      returningUser,
      keyboardSkipped,
      paywallHandled,
    }),
  };
}
