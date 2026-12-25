import { create } from 'zustand';

interface KeyboardRecoveryState {
  /**
   * When an `openwhispr://keyboard-full-access` deep link last arrived, cleared
   * once the recovery screen mounts or the post-auth effect claims it. Covers
   * links that arrive while AuthScreen renders *instead of* the navigator, where
   * expo-router cannot route them until sign-in completes.
   */
  deepLinkAtMs: number | null;
  markRecoveryDeepLink: () => void;
}

export const useKeyboardRecoveryStore = create<KeyboardRecoveryState>((set) => ({
  deepLinkAtMs: null,
  markRecoveryDeepLink: (): void => set({ deepLinkAtMs: Date.now() }),
}));

/**
 * Claims an outstanding recovery deep link, returning whether one was pending.
 * Called by `KeyboardFullAccessScreen` on mount (so a signed-in deep link never
 * lingers into a future sign-in) and by the post-auth effect in `app/_layout.tsx`.
 */
export function consumeRecoveryDeepLink(): boolean {
  const { deepLinkAtMs } = useKeyboardRecoveryStore.getState();
  if (deepLinkAtMs === null) return false;
  useKeyboardRecoveryStore.setState({ deepLinkAtMs: null });
  return true;
}
