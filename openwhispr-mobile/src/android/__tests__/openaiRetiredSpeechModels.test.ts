jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: require('zustand').create(() => ({ config: {} })),
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredentialReference: async (id: string) => `provider.${id}`,
  getProviderCredential: async () => ({ apiKey: 'fixture-key' }),
}));
import { useConfigStore } from '@/store/useConfigStore';
import { RETIRING, upgradeSavedModels } from '../settings/androidModels';
import { providerModels } from '../settings/ownKey';

require('../providers/register');

// OpenAI shuts these down on Feb 26, 2027 (the Mar 2025 mini snapshot on Jan 20, 2027).
const RETIRED = [
  'gpt-4o-transcribe',
  'gpt-4o-mini-transcribe',
  'gpt-4o-mini-transcribe-2025-03-20',
  'gpt-4o-mini-transcribe-2025-12-15',
  'gpt-4o-transcribe-diarize',
  'whisper-1',
];

const openai = (modelId: string) => ({ mode: 'providers', providerId: 'openai', modelId });

function withConfig(config: object) {
  const updateConfig = jest.fn(async (change: object) =>
    useConfigStore.setState({
      config: { ...useConfigStore.getState().config, ...change },
    } as never),
  );
  useConfigStore.setState({ updateConfig, config } as never);
  return updateConfig;
}

describe('OpenAI speech models OpenAI is shutting down', () => {
  it('offers none of them for dictation or uploads', () => {
    for (const id of RETIRED) expect(RETIRING.has(id)).toBe(true);
    for (const task of ['dictation', 'upload'] as const) {
      const models = providerModels('openai', task);
      expect(models).toContain('gpt-transcribe');
      for (const id of RETIRED) expect(models).not.toContain(id);
    }
  });

  it.each(RETIRED)('moves a saved %s for dictation and uploads to gpt-transcribe', async (id) => {
    const updateConfig = withConfig({
      inference: { dictation: openai(id), upload: openai(id) },
      rememberedInference: { dictation: { openai: openai(id) }, upload: { openai: openai(id) } },
    });
    await upgradeSavedModels();
    const config = useConfigStore.getState().config;
    expect(config?.inference?.dictation?.modelId).toBe('gpt-transcribe');
    expect(config?.inference?.upload?.modelId).toBe('gpt-transcribe');
    expect(config?.rememberedInference?.dictation?.openai?.modelId).toBe('gpt-transcribe');
    expect(config?.rememberedInference?.upload?.openai?.modelId).toBe('gpt-transcribe');
    expect(updateConfig).toHaveBeenCalledWith(expect.any(Object), 'retired_move');
  });

  it('leaves gpt-transcribe and live OpenAI meetings where they are', async () => {
    const updateConfig = withConfig({
      inference: { dictation: openai('gpt-transcribe'), meeting: openai('gpt-4o-transcribe') },
    });
    await upgradeSavedModels();
    expect(updateConfig).not.toHaveBeenCalled();
  });
});
