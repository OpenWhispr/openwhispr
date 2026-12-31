import { requiresRealAccount } from '@/lib/accountAccess';
import { keyboardDirectDictationEnabled } from '@/lib/keyboardDirectSetting';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { AppGroupStorage } from '../../modules/app-group-storage/src';

type AuthSnapshot = Pick<ReturnType<typeof useAuthStore.getState>, 'user' | 'sessionCookie'>;

// Only a real account's session reaches the keyboard: guests and anonymous onboarding
// sessions keep today's handoff, so their item is removed. The account id rides with the
// cookie, so the keyboard never sends one account's session with another's snapshot
// (KeyboardCredentialStore.cookie(from:for:)).
function keyboardCredential({ user, sessionCookie }: AuthSnapshot): string | null {
  if (requiresRealAccount(user) || !user) return null;
  if (!sessionCookie?.trim()) return null;
  return JSON.stringify({ userId: user.id, cookie: sessionCookie });
}

/**
 * Mirrors the session cookie into one Keychain item shared with the keyboard through the App
 * Group, so the keyboard can transcribe without opening the app. Writes only on a change, and
 * tries again after a failed write.
 */
export function startKeyboardCredentialSync(): () => void {
  let written: string | null | undefined;
  const sync = (): void => {
    const enabled = keyboardDirectDictationEnabled(useConfigStore.getState().config);
    const auth = useAuthStore.getState();
    // On launch, auth restoration may not have finished yet: preserve the previous launch's
    // Keychain session cookie rather than wiping it while `keyboard_direct_config` is kept.
    if (enabled && written === undefined && auth.isInitialized === false) return;
    const next = enabled ? keyboardCredential(auth) : null;
    if (next === written) return;
    if (AppGroupStorage.setKeyboardSessionCredential(next)) written = next;
  };
  sync();
  const stopAuth = useAuthStore.subscribe(sync);
  const stopConfig = useConfigStore.subscribe(sync);
  return () => {
    stopAuth();
    stopConfig();
  };
}
