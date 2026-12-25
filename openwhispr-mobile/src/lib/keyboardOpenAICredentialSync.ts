import { AppGroupStorage } from '../../modules/app-group-storage/src';
import { KEYBOARD_OPENAI_CREDENTIAL } from '@/lib/keyboardDirectOpenAI';
import {
  getProviderCredential,
  subscribeProviderCredentialChanges,
} from '@/services/providers/ProviderCredentials';

export interface KeyboardOpenAIKeySync {
  /** `owner` is who the keyboard's OpenAI snapshot names; null withdraws the key. */
  share: (owner: string | null) => void;
  stop: () => void;
}

/**
 * Mirrors the user's OpenAI key into one Keychain item shared with the keyboard, for as long as the
 * keyboard's snapshot sends to OpenAI. An unchanged key left by the last launch stays in place
 * while this one reads it again.
 */
export function startKeyboardOpenAIKeySync(): KeyboardOpenAIKeySync {
  if (!AppGroupStorage.supportsKeyboardDirectOpenAI) return { share: () => {}, stop: () => {} };
  let generation = 0;
  // Who currently needs the key; kept across failed reads/writes so a newly saved key re-syncs.
  let desiredOwner: string | null = null;
  // Undefined until a share succeeds, so a failed one is tried again on the next call.
  let shared: string | null | undefined;

  const share = (owner: string | null): void => {
    desiredOwner = owner;
    if (owner === shared) return;
    const token = ++generation;
    const withdraws = owner === null || shared !== undefined;
    shared = owner;
    if (withdraws && !AppGroupStorage.setKeyboardOpenAICredential(null)) {
      shared = undefined;
      return;
    }
    if (owner === null) return;
    getProviderCredential(KEYBOARD_OPENAI_CREDENTIAL)
      .then((credential) => {
        if (token !== generation) return;
        const value = credential
          ? JSON.stringify({ userId: owner, apiKey: credential.apiKey })
          : null;
        if (!AppGroupStorage.setKeyboardOpenAICredential(value)) shared = undefined;
      })
      .catch(() => {
        if (token === generation) shared = undefined;
      });
  };

  const unsubscribe = subscribeProviderCredentialChanges((reference) => {
    if (reference !== null && reference !== KEYBOARD_OPENAI_CREDENTIAL) return;
    const owner = desiredOwner;
    generation += 1;
    shared = undefined;
    AppGroupStorage.setKeyboardOpenAICredential(null);
    if (owner) share(owner);
  });

  return {
    share,
    stop: () => {
      generation += 1;
      desiredOwner = null;
      unsubscribe();
    },
  };
}
