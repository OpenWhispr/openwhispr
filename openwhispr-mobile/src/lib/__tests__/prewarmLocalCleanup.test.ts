import { OPENWHISPR_TUNED_SYSTEM_PROMPT } from '@/services/reasoning/buildProviderPrompt';
import {
  LocalCleanupModelService,
  resolveLocalCleanupChoice,
} from '@/services/reasoning/LocalCleanupModelService';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

const mockAuthState: { user: { isAnonymous?: boolean } | null } = { user: null };

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => mockAuthState,
  },
}));

jest.mock('@/services/reasoning/LocalCleanupModelService', () => ({
  LocalCleanupModelService: {
    isAvailable: jest.fn(() => true),
    prewarm: jest.fn(async () => true),
  },
  resolveLocalCleanupChoice: jest.fn(),
}));

jest.mock('@/lib/dictationHints', () => ({
  buildDictationHintTiers: jest.fn((includeSnippetTriggers: boolean) => ({
    personal: includeSnippetTriggers ? ['OpenWhispr', 'Ribbon 1'] : ['OpenWhispr'],
    shared: [],
  })),
}));

jest.mock('@/lib/snippets', () => ({
  splitLlmDictionary: jest.fn((tiers: { personal: string[]; shared: string[] }) => tiers),
}));

jest.mock('@/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: jest.fn(() => undefined),
}));

import { getActiveCustomCleanupPrompt } from '@/store/useCustomPromptsStore';
import { prewarmLocalCleanup } from '../prewarmLocalCleanup';

describe('prewarmLocalCleanup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthState.user = null;
    (LocalCleanupModelService.isAvailable as jest.Mock).mockReturnValue(true);
    (LocalCleanupModelService.prewarm as jest.Mock).mockResolvedValue(true);
    (resolveLocalCleanupChoice as jest.Mock).mockResolvedValue({
      choice: { engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-2b-v1-q4_k_m' },
      appleReadiness: { status: 'unavailable' },
    });
    useProcessingModeStore.setState({ activeMode: 'private' });
    useConfigStore.setState({
      config: {
        cleanupEnabled: true,
        preferredLanguage: 'en',
        inference: { cleanup: { mode: 'local', modelId: 'openwhispr-text-edit-2b-v1-q4_k_m' } },
      } as never,
    });
  });

  it('prewarms the resolved GGUF model with tuned prompt and snippet triggers for dictation contexts', async () => {
    const ok = await prewarmLocalCleanup({ context: 'recording' });

    expect(ok).toBe(true);
    expect(resolveLocalCleanupChoice).toHaveBeenCalledWith('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(LocalCleanupModelService.prewarm).toHaveBeenCalledWith(
      'openwhispr-text-edit-2b-v1-q4_k_m',
      expect.stringContaining(OPENWHISPR_TUNED_SYSTEM_PROMPT),
    );
    const passedPrompt = (LocalCleanupModelService.prewarm as jest.Mock).mock.calls[0][1] as string;
    expect(passedPrompt).toContain('OpenWhispr, Ribbon 1');
  });

  it('skips when cleanup is disabled, routed to Cloud, or resolved to Apple Intelligence', async () => {
    useConfigStore.setState({ config: { cleanupEnabled: false } as never });
    expect(await prewarmLocalCleanup({ context: 'recording' })).toBe(false);

    useConfigStore.setState({
      config: { cleanupEnabled: true, inference: { cleanup: { mode: 'openwhispr' } } } as never,
    });
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    expect(await prewarmLocalCleanup({ context: 'recording' })).toBe(false);

    useConfigStore.setState({
      config: { cleanupEnabled: true, inference: { cleanup: { mode: 'local' } } } as never,
    });
    (resolveLocalCleanupChoice as jest.Mock).mockResolvedValueOnce({
      choice: { engine: 'apple-fm' },
      appleReadiness: { status: 'ready' },
    });
    expect(await prewarmLocalCleanup({ context: 'keyboard' })).toBe(false);
    expect(LocalCleanupModelService.prewarm).not.toHaveBeenCalled();
  });

  it('includes auto-detect LANGUAGE CONTEXT when preferredLanguage is auto or unset', async () => {
    useConfigStore.setState({
      config: {
        cleanupEnabled: true,
        preferredLanguage: 'auto',
        inference: { cleanup: { mode: 'local', modelId: 'openwhispr-text-edit-2b-v1-q4_k_m' } },
      } as never,
    });

    await prewarmLocalCleanup({ context: 'recording' });
    const passedPrompt = (LocalCleanupModelService.prewarm as jest.Mock).mock.calls[0][1] as string;
    expect(passedPrompt).toContain(
      'LANGUAGE CONTEXT: The language preference is set to auto-detect.',
    );
  });

  it('prewarms a custom cleanup prompt as cleanup sends it on auto-detect: no language line', async () => {
    useConfigStore.setState({
      config: {
        cleanupEnabled: true,
        preferredLanguage: 'auto',
        inference: { cleanup: { mode: 'local' } },
      } as never,
    });
    (getActiveCustomCleanupPrompt as jest.Mock).mockReturnValueOnce('Convert to bullet points.');

    await prewarmLocalCleanup({ context: 'recording' });
    const passedPrompt = (LocalCleanupModelService.prewarm as jest.Mock).mock.calls[0][1] as string;
    expect(passedPrompt).not.toContain('LANGUAGE CONTEXT');
    expect(passedPrompt.startsWith('Convert to bullet points.')).toBe(true);
  });
});
