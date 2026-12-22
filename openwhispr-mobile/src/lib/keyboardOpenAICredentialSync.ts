import { AppGroupStorage } from '../../modules/app-group-storage/src';
import {
  KEYBOARD_BYOK_GUEST,
  KEYBOARD_OPENAI_CREDENTIAL,
  keyboardOpenAIRoute,
} from '@/lib/keyboardDirectOpenAI';
import { keyboardDirectDictationEnabled } from '@/lib/keyboardDirectSetting';
import { requiresRealAccount } from '@/lib/accountAccess';
import { snapshotTranscriptionJob } from '@/lib/inferenceRouting';
import {
  getProviderCredential,
  subscribeProviderCredentialChanges,
} from '@/services/providers/ProviderCredentials';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

export function startKeyboardOpenAICredentialSync(): () => void {
  if (!AppGroupStorage.supportsKeyboardDirectOpenAI) return () => {};
  let generation = 0;
  let previous: string | null | undefined;
  const sync = (force = false): void => {
    const { user } = useAuthStore.getState();
    const owner = requiresRealAccount(user) ? KEYBOARD_BYOK_GUEST : user!.id;
    let active = false;
    try {
      active =
        keyboardDirectDictationEnabled(useConfigStore.getState().config) &&
        keyboardOpenAIRoute(snapshotTranscriptionJob('dictation', ['cleanup'])) !== null;
    } catch {
      /* Missing setup keeps the handoff. */
    }
    const next = active ? owner : null;
    if (!force && previous === next) return;
    previous = next;
    const token = ++generation;
    // Invalidate immediately on sign-out, route switch or provider credential mutation.
    if (!AppGroupStorage.setKeyboardOpenAICredential(null)) {
      previous = undefined; // Retry failed secure-store invalidation on the next state change.
      return;
    }
    if (!next) return;
    getProviderCredential(KEYBOARD_OPENAI_CREDENTIAL)
      .then((credential) => {
        if (token !== generation || !credential) return;
        if (
          !AppGroupStorage.setKeyboardOpenAICredential(
            JSON.stringify({ userId: next, apiKey: credential.apiKey }),
          )
        )
          previous = undefined;
      })
      .catch(() => {
        /* Keep the item absent; never log provider secrets. */
      });
  };
  sync(true);
  const stops = [
    useAuthStore.subscribe(() => sync()),
    useConfigStore.subscribe(() => sync()),
    useProcessingModeStore.subscribe(() => sync()),
    subscribeProviderCredentialChanges((reference) => {
      if (reference === null || reference === KEYBOARD_OPENAI_CREDENTIAL) sync(true);
    }),
  ];
  return () => {
    ++generation;
    stops.forEach((stop) => stop());
  };
}
