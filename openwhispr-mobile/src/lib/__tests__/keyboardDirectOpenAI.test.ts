import {
  KEYBOARD_BYOK_GUEST,
  keyboardOpenAIOwner,
  keyboardOpenAIRoute,
  policyAllowsKeyboardOpenAI,
} from '@/lib/keyboardDirectOpenAI';
import type { TranscriptionJobRoute } from '@/lib/inferenceRouting';
import type { InferencePolicy } from '@/lib/mobileProviders';

jest.mock('@/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous?: boolean } | null) =>
    !user || Boolean(user.isAnonymous),
}));

const route = {
  mode: 'providers' as const,
  scope: 'dictation' as const,
  providerId: 'openai',
  modelId: 'gpt-4o-transcribe',
  endpoint: 'https://api.openai.com/v1',
  credentialRef: 'provider.openai',
};
const job: TranscriptionJobRoute = { provider: 'byok', inferenceRoute: route };

it('pins the built-in provider endpoint and credential reference', () => {
  expect(keyboardOpenAIRoute(job)).toEqual({ model: route.modelId, cleanupModel: null });
  for (const override of [
    { endpoint: 'https://other.example/v1' },
    { endpoint: 'http://api.openai.com/v1' },
    { endpoint: 'https://api.openai.com.evil.example/v1' },
    { providerId: 'custom' },
    { credentialRef: 'provider.groq' },
  ]) {
    expect(keyboardOpenAIRoute({ ...job, inferenceRoute: { ...route, ...override } })).toBeNull();
  }
});

it('names an owner only once sign-in is restored, and never takes nobody for a guest', () => {
  const user = { id: 'u1', email: 'a@example.com', emailVerified: true, isAnonymous: false };
  const auth = { user: null, isGuest: false, isInitialized: true };
  expect(keyboardOpenAIOwner({ ...auth, isInitialized: false })).toBeUndefined();
  expect(keyboardOpenAIOwner(auth)).toBeNull();
  expect(keyboardOpenAIOwner({ ...auth, isGuest: true })).toBe(KEYBOARD_BYOK_GUEST);
  expect(keyboardOpenAIOwner({ ...auth, user: { ...user, isAnonymous: true } })).toBe(
    KEYBOARD_BYOK_GUEST,
  );
  expect(keyboardOpenAIOwner({ ...auth, user })).toBe('u1');
});

it('follows the organization policy for each provider request the keyboard would make', () => {
  const cleaned: TranscriptionJobRoute = {
    ...job,
    cleanupRoute: { ...route, scope: 'cleanup', modelId: 'gpt-5-mini' },
  };
  const openAI = { allowedModes: ['providers'], allowedByokProviders: ['openai'] };
  const none = { allowedModes: ['openwhispr'], allowedByokProviders: [] };
  const managed = (transcription: typeof openAI, llm: typeof openAI): InferencePolicy => ({
    status: 'managed',
    transcription,
    llm,
    agentEnabled: true,
  });

  expect(policyAllowsKeyboardOpenAI(cleaned, { status: 'unmanaged' }, true)).toBe(true);
  expect(policyAllowsKeyboardOpenAI(cleaned, { status: 'pending' }, true)).toBe(false);
  expect(policyAllowsKeyboardOpenAI(cleaned, managed(openAI, openAI), true)).toBe(true);
  expect(policyAllowsKeyboardOpenAI(cleaned, managed(none, openAI), true)).toBe(false);
  expect(policyAllowsKeyboardOpenAI(cleaned, managed(openAI, none), true)).toBe(false);
  expect(policyAllowsKeyboardOpenAI(cleaned, managed(openAI, none), false)).toBe(true);
});
