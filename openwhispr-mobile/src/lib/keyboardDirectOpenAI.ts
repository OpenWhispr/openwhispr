import type { TranscriptionJobRoute } from '@/lib/inferenceRouting';
import type { InferenceRoute } from '@/lib/mobileProviders';

/** A device-local owner for BYOK guests. Never used for Cloud/Local outbox records. */
export const KEYBOARD_BYOK_GUEST = 'device:keyboard-openai';
export const KEYBOARD_OPENAI_CREDENTIAL = 'provider.openai';
export const KEYBOARD_OPENAI_ENDPOINT = 'https://api.openai.com/v1';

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
