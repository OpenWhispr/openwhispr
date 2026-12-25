import { requiresRealAccount } from '@/lib/accountAccess';
import type { TranscriptionJobRoute } from '@/lib/inferenceRouting';
import {
  resolveMobileInferenceRoute,
  type InferencePolicy,
  type InferenceRoute,
} from '@/lib/mobileProviders';
import type { useAuthStore } from '@/store/useAuthStore';

/** Owns the OpenAI takes of a user without an account. Never used for Cloud or Local records. */
export const KEYBOARD_BYOK_GUEST = 'device:keyboard-openai';
export const KEYBOARD_OPENAI_CREDENTIAL = 'provider.openai';
export const KEYBOARD_OPENAI_ENDPOINT = 'https://api.openai.com/v1';

type AuthSnapshot = Pick<
  ReturnType<typeof useAuthStore.getState>,
  'user' | 'isGuest' | 'isInitialized'
>;

/**
 * Who the keyboard's OpenAI takes belong to: the signed-in account, or this device for a guest.
 * Undefined until sign-in is restored, and null for nobody, which is also how an account whose
 * session couldn't be read at launch looks: it must not be taken for a guest.
 */
export function keyboardOpenAIOwner(auth: AuthSnapshot): string | null | undefined {
  if (!auth.isInitialized) return undefined;
  if (auth.user && !requiresRealAccount(auth.user)) return auth.user.id;
  return auth.user || auth.isGuest ? KEYBOARD_BYOK_GUEST : null;
}

function openAIModel(route: InferenceRoute | undefined): string | null {
  return route?.mode === 'providers' &&
    route.providerId === 'openai' &&
    route.credentialRef === KEYBOARD_OPENAI_CREDENTIAL &&
    route.endpoint.replace(/\/+$/, '') === KEYBOARD_OPENAI_ENDPOINT &&
    route.modelId.trim()
    ? route.modelId
    : null;
}

/** Deliberately only the built-in OpenAI endpoint. Custom/Azure/Groq retain app handoff. */
export function keyboardOpenAIRoute(job: TranscriptionJobRoute): {
  model: string;
  cleanupModel: string | null;
} | null {
  if (job.provider !== 'byok') return null;
  const model = openAIModel(job.inferenceRoute);
  return model ? { model, cleanupModel: openAIModel(job.cleanupRoute) } : null;
}

/**
 * Whether the organization allows every provider request the keyboard would make for `job`. The app
 * checks before each request (`resolveMobileProviderRoute`); the keyboard can't, so it is only
 * given a route that passes.
 */
export function policyAllowsKeyboardOpenAI(
  job: TranscriptionJobRoute,
  policy: InferencePolicy,
  cleanupEnabled: boolean,
): boolean {
  return [job.inferenceRoute, cleanupEnabled ? job.cleanupRoute : undefined].every(
    (route) =>
      route?.mode !== 'providers' ||
      resolveMobileInferenceRoute({ scope: route.scope, selection: route, policy }).ok,
  );
}
