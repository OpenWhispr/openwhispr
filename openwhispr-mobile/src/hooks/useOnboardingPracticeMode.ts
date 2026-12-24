import { useEffect } from 'react';
import { useConfigStore } from '@/store/useConfigStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

/**
 * Lets an onboarding practice step run on Cloud before the user has chosen a mode. Reports whether
 * Local is in effect instead, in which case the step shows an example rather than a live try.
 * Pass `enabled = false` when showing a non-live preview so global mode state stays untouched.
 */
export function useOnboardingPracticeMode(enabled = true): { localSelected: boolean } {
  const selectedMode = useOnboardingStore((state) => state.selectedMode);
  // Replaying onboarding starts with no choice made, but a saved Local default still stands.
  const savedMode = useConfigStore((state) => state.config?.defaultMode);
  const localSelected = (selectedMode ?? savedMode) === 'private';

  useEffect(() => {
    // Practice may use Cloud before the choice, but must never override a Local choice.
    if (!enabled || selectedMode !== null || localSelected) return;
    const previous = useProcessingModeStore.getState();
    previous.setActiveMode('cloud', true);
    return () => {
      useProcessingModeStore.getState().setActiveMode(previous.activeMode, previous.isUserOverride);
    };
  }, [enabled, selectedMode, localSelected]);

  return { localSelected };
}
