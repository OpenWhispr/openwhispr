import type { UserConfig } from '@/android/types';
import {
  getReasoningCapability,
  normalizeReasoningEffort,
  scopedReasoningEffort,
} from '../providers/reasoningLevels';
import { resolveMobileInferenceRoute } from '../providers/mobileProviders';
import { geminiTextProvider } from '../providers/gemini';
import {
  createProviderExecution,
  type ProviderExecutionDependencies,
} from '@/services/providers/ProviderExecution.android';
import { fableEnglish } from '../processingFable/strings';
import { fableTranslations } from '../processingFable/translations';
import '../providers/register';

const mockKeys = new Map<string, string>([
  ['provider.openai', 'sk-openai'],
  ['provider.gemini', 'AIza-gemini'],
  ['provider.groq', 'gsk-groq'],
  ['provider.openrouter', 'sk-or'],
]);

jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredential: async (reference: string) =>
    mockKeys.has(reference) ? { apiKey: mockKeys.get(reference) } : null,
  getProviderCredentialReference: async (id: string) =>
    id === 'custom' ? `custom.${'a'.repeat(64)}` : `provider.${id}`,
  getProviderCredentialStatus: async (reference: string) => ({
    isConfigured: mockKeys.has(reference),
  }),
  removeProviderCredential: async (reference: string) => void mockKeys.delete(reference),
  setProviderCredential: async (reference: string, value: { apiKey: string }) =>
    void mockKeys.set(reference, value.apiKey),
  subscribeProviderCredentialChanges: () => () => undefined,
}));
jest.mock('../settings/kit', () => ({ showToast: jest.fn() }));
jest.mock('../models', () => ({
  DEFAULT_TEXT_MODEL: 'qwen-small',
  ANDROID_MODELS: {
    'parakeet-v3': { title: 'Parakeet v3', bytes: 670_000_000 },
    'qwen35-2b': { title: 'Qwen3.5 2B', bytes: 1_280_000_000 },
    'qwen-balanced': { title: 'Qwen3 1.7B', bytes: 1_100_000_000 },
    'qwen-small': { title: 'Qwen 0.5B', bytes: 491_400_032 },
  },
  modelReady: async () => true,
  downloadAndroidModel: jest.fn(async () => undefined),
  cancelAndroidDownload: jest.fn(async () => undefined),
  removeAndroidModel: jest.fn(async () => undefined),
  useModelDownloads: Object.assign(() => ({}), {
    getState: () => ({ progress: {} }),
    subscribe: () => () => undefined,
  }),
}));

const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  },
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const places = require('../processingFable/places') as typeof import('../processingFable/places');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useConfigStore } =
  require('@/android/store/useConfigStore') as typeof import('@/android/store/useConfigStore');

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('Android BYOK reasoning levels', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as never;
    useConfigStore.setState({
      config: { inference: {} } as UserConfig,
      updateConfig: async (change: Partial<UserConfig>) => {
        useConfigStore.setState((state) => ({
          config: { ...state.config, ...change } as UserConfig,
        }));
      },
    } as never);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  test('lists real options per BYOK model and hides custom, local, and non-reasoning models', () => {
    expect(getReasoningCapability('openai', 'gpt-6-luna')).toEqual({
      options: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'medium',
    });
    expect(getReasoningCapability('openai', 'gpt-6-astra')?.options).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(getReasoningCapability('gemini', 'gemini-3.5-flash-lite')).toEqual({
      options: ['minimal', 'low', 'medium', 'high'],
      cleanupDefault: 'minimal',
      defaultLevel: 'minimal',
    });
    expect(getReasoningCapability('gemini', 'gemini-3.1-flash-lite')?.options).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
    ]);
    expect(getReasoningCapability('gemini', 'gemini-3-flash-preview')?.options).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
    ]);
    expect(getReasoningCapability('gemini', 'gemini-4-carbon')?.options).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(getReasoningCapability('groq', 'openai/gpt-oss-120b')?.options).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(getReasoningCapability('openrouter', 'openai/gpt-6.1-terra')?.options).toContain('high');

    // Hidden on custom servers and non-reasoning BYOK models.
    expect(getReasoningCapability('custom', 'gpt-6-luna')).toBeNull();
    expect(getReasoningCapability('openai', 'gpt-4.1')).toBeNull();
    expect(getReasoningCapability('groq', 'qwen/qwen3.8-27b')).toBeNull();
    expect(getReasoningCapability('openrouter', 'anthropic/claude-haiku-5.5')).toBeNull();
    expect(getReasoningCapability('openrouter', 'google/gemma-4-31b-it')).toBeNull();
  });

  test('scopes reasoning levels to cleanup and agent only, stripping unsupported choices', () => {
    expect(normalizeReasoningEffort('openai', 'gpt-6-luna', 'none')).toBe('none');
    expect(normalizeReasoningEffort('openai', 'gpt-6-astra', 'none')).toBeUndefined();
    expect(scopedReasoningEffort('cleanup', 'openai', 'gpt-6-luna', 'low')).toBe('low');
    expect(scopedReasoningEffort('agent', 'openai', 'gpt-6-luna', 'high')).toBe('high');
    expect(scopedReasoningEffort('notes', 'openai', 'gpt-6-luna', 'high')).toBeUndefined();
    expect(scopedReasoningEffort('noteChat', 'openai', 'gpt-6-luna', 'high')).toBeUndefined();

    const resolvedCleanup = resolveMobileInferenceRoute({
      scope: 'cleanup',
      selection: {
        mode: 'providers',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        credentialRef: 'provider.openai',
        reasoningEffort: 'low',
      },
      policy: { status: 'unmanaged' },
    });
    expect(resolvedCleanup).toEqual({
      ok: true,
      route: {
        mode: 'providers',
        scope: 'cleanup',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        endpoint: 'https://api.openai.com/v1',
        credentialRef: 'provider.openai',
        reasoningEffort: 'low',
      },
    });

    const resolvedNotes = resolveMobileInferenceRoute({
      scope: 'notes',
      selection: {
        mode: 'providers',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        credentialRef: 'provider.openai',
        reasoningEffort: 'high',
      },
      policy: { status: 'unmanaged' },
    });
    expect(resolvedNotes.ok && resolvedNotes.route).not.toHaveProperty('reasoningEffort');
  });

  test('sends reasoning_effort for OpenAI/Groq, reasoning.effort for OpenRouter, and omits on Auto or connection tests', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const deps: ProviderExecutionDependencies = {
      getCredential: async (ref) => ({ apiKey: mockKeys.get(ref) ?? 'key' }),
      fileSize: async () => 0,
      request: async (url, init) => {
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse({ choices: [{ message: { content: 'Clean text.' } }] });
      },
      requestFile: jest.fn(),
    };
    const execution = createProviderExecution(deps);

    // OpenAI chosen level -> reasoning_effort
    await execution.processProviderText({
      route: {
        mode: 'providers',
        scope: 'cleanup',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        endpoint: 'https://api.openai.com/v1',
        credentialRef: 'provider.openai',
        reasoningEffort: 'none',
      },
      text: 'um hello',
      systemPrompt: 'Clean.',
    });
    expect(requests[0]?.body.reasoning_effort).toBe('none');
    expect(requests[0]?.body.reasoning).toBeUndefined();

    // OpenAI Auto -> omits reasoning_effort
    await execution.processProviderText({
      route: {
        mode: 'providers',
        scope: 'cleanup',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        endpoint: 'https://api.openai.com/v1',
        credentialRef: 'provider.openai',
      },
      text: 'um hello',
      systemPrompt: 'Clean.',
    });
    expect(requests[1]?.body.reasoning_effort).toBeUndefined();

    // OpenRouter chosen level -> reasoning: { effort }
    await execution.processProviderText({
      route: {
        mode: 'providers',
        scope: 'agent',
        providerId: 'openrouter',
        modelId: 'openai/gpt-6.1-terra',
        endpoint: 'https://openrouter.ai/api/v1',
        credentialRef: 'provider.openrouter',
        reasoningEffort: 'high',
      },
      text: 'Summarize this',
      systemPrompt: 'Assistant.',
    });
    expect(requests[2]?.body.reasoning).toEqual({ effort: 'high' });
    expect(requests[2]?.body.reasoning_effort).toBeUndefined();

    // Connection test strips reasoningEffort even if passed on route.
    await execution.testProviderConnection({
      route: {
        mode: 'providers',
        scope: 'cleanup',
        providerId: 'openai',
        modelId: 'gpt-6-luna',
        endpoint: 'https://api.openai.com/v1',
        credentialRef: 'provider.openai',
        reasoningEffort: 'max',
      },
    });
    expect(requests[3]?.body.reasoning_effort).toBeUndefined();
  });

  test('passes explicit reasoningEffort to Gemini thinkingConfig on both cleanup and Assistant', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Ok.' }] } }],
      }),
    );

    await geminiTextProvider.complete({
      apiKey: 'AIza-gemini',
      modelId: 'gemini-3.5-flash-lite',
      scope: 'cleanup',
      systemPrompt: 'Clean.',
      messages: [{ role: 'user', content: 'hi' }],
      reasoningEffort: 'high',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'high', includeThoughts: false },
    });

    await geminiTextProvider.complete({
      apiKey: 'AIza-gemini',
      modelId: 'gemini-4-carbon',
      scope: 'agent',
      systemPrompt: 'Assist.',
      messages: [{ role: 'user', content: 'hi' }],
      reasoningEffort: 'low',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'low', includeThoughts: false },
    });

    // Assistant on Auto omits thinkingConfig so Gemini uses its model default.
    await geminiTextProvider.complete({
      apiKey: 'AIza-gemini',
      modelId: 'gemini-4-carbon',
      scope: 'agent',
      systemPrompt: 'Assist.',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2][1].body)).generationConfig).toBeUndefined();
  });

  test('keeps Text cleanup and Assistant reasoning independent, remembers per provider, and resets unsupported levels on model switch', async () => {
    await places.runOnSource('openai', 'cleanup', 'gpt-6-luna');
    await places.runOnSource('openai', 'agent', 'gpt-6-luna');

    await places.setTaskReasoningEffort('openai', 'cleanup', 'gpt-6-luna', 'none');
    await places.setTaskReasoningEffort('openai', 'agent', 'gpt-6-luna', 'high');

    let current = useConfigStore.getState().config!;
    expect(places.placementOf(current, 'cleanup', 'cloud', 'account')).toEqual({
      place: 'key',
      source: 'openai',
      modelId: 'gpt-6-luna',
      reasoningEffort: 'none',
    });
    expect(places.placementOf(current, 'agent', 'cloud', 'account')).toEqual({
      place: 'key',
      source: 'openai',
      modelId: 'gpt-6-luna',
      reasoningEffort: 'high',
    });

    // Switching Assistant to GPT-6 Astra keeps 'high' (supported), while switching Cleanup to
    // GPT-6 Astra drops 'none' (unsupported on Astra -> Auto).
    await places.runOnSource('openai', 'agent', 'gpt-6-astra');
    await places.runOnSource('openai', 'cleanup', 'gpt-6-astra');
    current = useConfigStore.getState().config!;
    expect(places.placementOf(current, 'agent', 'cloud', 'account').reasoningEffort).toBe('high');
    expect(
      places.placementOf(current, 'cleanup', 'cloud', 'account').reasoningEffort,
    ).toBeUndefined();

    // Setting back to Auto (null) clears the saved effort cleanly.
    await places.setTaskReasoningEffort('openai', 'agent', 'gpt-6-astra', null);
    current = useConfigStore.getState().config!;
    expect(
      places.placementOf(current, 'agent', 'cloud', 'account').reasoningEffort,
    ).toBeUndefined();
  });

  test('translates every reasoning string across all 10 Android locales', () => {
    const reasoningKeys = Object.keys(fableEnglish).filter(
      (key) => key.startsWith('reasoning') || key === 'onlyThisTaskReasoning',
    );
    expect(reasoningKeys.length).toBeGreaterThanOrEqual(19);
    for (const [locale, bundle] of Object.entries(fableTranslations)) {
      for (const key of reasoningKeys) {
        expect({ locale, key, value: bundle[key as keyof typeof bundle] }).toEqual({
          locale,
          key,
          value: expect.any(String),
        });
      }
    }
  });
});
