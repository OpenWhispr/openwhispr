import { keyboardOpenAIRoute } from '@/lib/keyboardDirectOpenAI';
import type { TranscriptionJobRoute } from '@/lib/inferenceRouting';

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
