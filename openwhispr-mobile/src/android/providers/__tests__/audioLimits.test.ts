import { PROVIDER_AUDIO_LIMIT_BYTES, providerAudioLimitBytes } from '../audioLimits';

it('takes each provider’s own upload limit, and OpenAI’s for the rest', () => {
  expect(providerAudioLimitBytes('deepgram')).toBe(2_000_000_000);
  expect(providerAudioLimitBytes('assemblyai')).toBe(2_200_000_000);
  for (const providerId of ['openai', 'groq', 'custom'])
    expect(providerAudioLimitBytes(providerId)).toBe(PROVIDER_AUDIO_LIMIT_BYTES);
  expect(PROVIDER_AUDIO_LIMIT_BYTES).toBe(25 * 1024 * 1024);
});
