import {
  buildApiUrl,
  buildAzureTranscriptionUrl,
  DEFAULT_AZURE_TRANSCRIPTION_API_VERSION,
  getModelListBaseCandidates,
  isAzureOpenAIEndpoint,
  isSecureHttpEndpoint,
  normalizeBaseUrl,
} from '../providerEndpoints';

it('allows plain HTTP only for private-network hosts', () => {
  expect(isSecureHttpEndpoint('https://server.example/v1')).toBe(true);
  expect(isSecureHttpEndpoint('http://10.0.0.2:8000/v1')).toBe(true);
  expect(isSecureHttpEndpoint('http://100.101.102.103/v1')).toBe(true);
  expect(isSecureHttpEndpoint('http://box.tailnet.ts.net/v1')).toBe(true);
  expect(isSecureHttpEndpoint('http://[fd00::1]:8000/v1')).toBe(true);
  expect(isSecureHttpEndpoint('http://10.example.com/v1')).toBe(false);
  expect(isSecureHttpEndpoint('http://server.example/v1')).toBe(false);
  expect(isSecureHttpEndpoint('not a url')).toBe(false);
});

it('normalizes pasted endpoint URLs to their API base', () => {
  expect(normalizeBaseUrl(' https://server.example/v1/chat/completions ')).toBe(
    'https://server.example/v1',
  );
  expect(normalizeBaseUrl('https://server.example/v1/audio/transcriptions')).toBe(
    'https://server.example/v1',
  );
  expect(normalizeBaseUrl('https://server.example/v1/')).toBe('https://server.example/v1');
  expect(buildApiUrl('https://server.example/v1/', 'models')).toBe(
    'https://server.example/v1/models',
  );
});

it('detects Azure OpenAI resource hosts', () => {
  expect(isAzureOpenAIEndpoint('https://r.openai.azure.com/openai/v1')).toBe(true);
  expect(isAzureOpenAIEndpoint('https://r.cognitiveservices.azure.com/openai/v1')).toBe(true);
  expect(isAzureOpenAIEndpoint('https://r.services.ai.azure.com/openai/v1')).toBe(true);
  expect(isAzureOpenAIEndpoint('https://api.openai.com/v1')).toBe(false);
  expect(isAzureOpenAIEndpoint('not a url')).toBe(false);
});

it('builds Azure deployment transcription URLs with default api-version', () => {
  expect(
    buildAzureTranscriptionUrl('https://r.openai.azure.com/openai/v1', 'gpt-4o-transcribe'),
  ).toBe(
    `https://r.openai.azure.com/openai/deployments/gpt-4o-transcribe/audio/transcriptions?api-version=${DEFAULT_AZURE_TRANSCRIPTION_API_VERSION}`,
  );
  expect(
    buildAzureTranscriptionUrl('https://r.cognitiveservices.azure.com/openai/v1', 'whisper-1'),
  ).toBe(
    `https://r.cognitiveservices.azure.com/openai/deployments/whisper-1/audio/transcriptions?api-version=${DEFAULT_AZURE_TRANSCRIPTION_API_VERSION}`,
  );
  expect(buildAzureTranscriptionUrl('https://r.openai.azure.com/openai/v1', '')).toBeNull();
  expect(
    buildAzureTranscriptionUrl(
      normalizeBaseUrl('https://r.openai.azure.com/openai/deployments/pinned/audio/transcriptions'),
      'whisper-1',
    ),
  ).toBe(
    `https://r.openai.azure.com/openai/deployments/pinned/audio/transcriptions?api-version=${DEFAULT_AZURE_TRANSCRIPTION_API_VERSION}`,
  );
  expect(getModelListBaseCandidates('https://r.openai.azure.com/')).toEqual([
    'https://r.openai.azure.com',
    'https://r.openai.azure.com/openai/v1',
  ]);
});
