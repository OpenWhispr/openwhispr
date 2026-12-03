import { PROVIDER_AUDIO_LIMIT_BYTES, providerAudioLimitBytes } from '../audioLimits';

it('takes each provider’s own upload limit, and OpenAI’s for the rest', () => {
  expect(providerAudioLimitBytes('deepgram')).toBe(2_000_000_000);
  expect(providerAudioLimitBytes('assemblyai')).toBe(2_200_000_000);
  for (const providerId of ['openai', 'groq', 'custom'])
    expect(providerAudioLimitBytes(providerId)).toBe(PROVIDER_AUDIO_LIMIT_BYTES);
  expect(PROVIDER_AUDIO_LIMIT_BYTES).toBe(25 * 1024 * 1024);
});

it('takes the limit a provider with its own client declares (Gemini’s inline audio)', () => {
  const { registerTranscriptionProvider } =
    require('../mobileProviders') as typeof import('../mobileProviders');
  registerTranscriptionProvider({
    id: 'limited-test',
    name: 'Limited',
    endpoint: 'https://example.com',
    models: [],
    maxAudioBytes: 14 * 1024 * 1024,
    transcribe: async () => ({ text: '', duration: 0 }),
  });
  expect(providerAudioLimitBytes('limited-test')).toBe(14 * 1024 * 1024);
});
