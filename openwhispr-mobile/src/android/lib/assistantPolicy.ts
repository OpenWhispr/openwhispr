import { useSyncExternalStore } from 'react';
import type { InferencePolicy } from '@/android/providers/mobileProviders';

/**
 * A managed workspace's "assistant off" switch (`features.agentEnabled: false`). It turns off the
 * bubble's Assistant, Translate and Edit selection wherever they would run: OpenWhispr Cloud refuses
 * them itself (`requestPurpose: 'agent'`), and On device never asks the server, so the app applies
 * it from the workspace policy. Only a policy the phone has actually received turns it off: a
 * pending or unreadable one never does, so being offline never takes the Assistant away.
 */

/** The API's own words for the refusal (openwhispr-api `FEATURE_BLOCKED_MESSAGES.agent`). */
export const ASSISTANT_OFF_BY_WORKSPACE = 'Agent features are turned off by your organization.';

function policyModule(): typeof import('@/android/shared/services/providers/ProviderPolicy') {
  return require('@/android/shared/services/providers/ProviderPolicy') as typeof import('@/android/shared/services/providers/ProviderPolicy');
}

export function assistantOffInPolicy(policy: InferencePolicy): boolean {
  return policy.status === 'managed' && policy.agentEnabled === false;
}

/** From the policy last saved on this phone; never waits on the network. */
export function assistantOffByWorkspace(): boolean {
  try {
    return assistantOffInPolicy(policyModule().peekProviderPolicy());
  } catch {
    return false;
  }
}

/**
 * Asks the server for the current policy, waiting at most [waitMs]; after that (or offline) the
 * policy last saved on this phone decides. The fetch keeps going and saves what it gets. The API
 * lets clients reuse its answer for 5 minutes (`Cache-Control: private, max-age=300`), as desktop
 * does, so an admin's change reaches the phone within about 5 minutes of its last read.
 */
export async function refreshAssistantPolicy(waitMs = 1500): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetched = policyModule()
      .getProviderPolicy()
      .catch(() => null);
    const policy = await Promise.race([
      fetched,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    return policy && policy.status !== 'pending'
      ? assistantOffInPolicy(policy)
      : assistantOffByWorkspace();
  } catch {
    return assistantOffByWorkspace();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs [listener] when a newly saved policy may have turned the Assistant on or off. */
export function subscribeAssistantPolicy(listener: () => void): () => void {
  try {
    return policyModule().subscribeProviderPolicy(listener);
  } catch {
    return () => undefined;
  }
}

function subscribeAssistantOff(listener: () => void): () => void {
  const stopPolicy = subscribeAssistantPolicy(listener);
  let stopAuth = (): void => undefined;
  try {
    // Loaded on use, like the policy: this file sits under the bubble's settings, which load early.
    const { useAuthStore } =
      require('@/android/store/useAuthStore') as typeof import('@/android/store/useAuthStore');
    stopAuth = useAuthStore.subscribe(listener);
  } catch {
    // Without the auth store the screen still follows saved policies.
  }
  return (): void => {
    stopPolicy();
    stopAuth();
  };
}

/** For screens: true while the signed-in workspace has the assistant turned off. */
export function useAssistantOffByWorkspace(): boolean {
  return useSyncExternalStore(subscribeAssistantOff, assistantOffByWorkspace);
}
