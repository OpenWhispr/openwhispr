import { streamAgentText } from '../AgentStreamClient';
import { processProviderText } from '@/services/providers/ProviderExecution';
import {
  getInferenceSelection,
  resolveMobileProviderRoute,
  type ProviderRoute,
} from '@/lib/inferenceRouting';
import { fetch } from 'expo/fetch';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@/lib/apiClient', () => ({
  ApiError: class extends Error {},
  BASE_URL: 'https://api.example.test',
}));
jest.mock('@/lib/inferenceRouting', () => ({
  getInferenceSelection: jest.fn(),
  resolveMobileProviderRoute: jest.fn(),
}));
jest.mock('@/services/providers/ProviderExecution', () => ({ processProviderText: jest.fn() }));

const route: ProviderRoute = {
  mode: 'providers',
  scope: 'agent',
  providerId: 'openai',
  modelId: 'gpt-4o-mini',
  endpoint: 'https://api.openai.com/v1',
  credentialRef: 'provider.openai',
};
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getInferenceSelection).mockReturnValue(route);
  jest.mocked(resolveMobileProviderRoute).mockResolvedValue(route);
  jest.mocked(processProviderText).mockResolvedValue({ text: 'new draft', model: route.modelId });
});

it('preserves role-separated history and cancellation on direct provider composition', async () => {
  const controller = new AbortController();
  await expect(
    streamAgentText({
      messages: [
        { role: 'user', content: 'write a note' },
        { role: 'assistant', content: 'old draft' },
        { role: 'user', content: 'make it formal' },
      ],
      systemPrompt: 'Compose text.',
      signal: controller.signal,
    }),
  ).resolves.toBe('new draft');
  expect(processProviderText).toHaveBeenCalledWith(
    expect.objectContaining({
      route,
      text: 'make it formal',
      messages: [
        { role: 'user', content: 'write a note' },
        { role: 'assistant', content: 'old draft' },
      ],
      systemPrompt: 'Compose text.',
      signal: expect.anything(),
    }),
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('uses the persisted provider route after provider settings change', async () => {
  jest.mocked(getInferenceSelection).mockReturnValue({ mode: 'openwhispr' });
  await streamAgentText({
    messages: [{ role: 'user', content: 'revise' }],
    systemPrompt: 'Compose text.',
    inferenceRoute: route,
  });
  // The provider saved for the voice assistant is the user's choice, so Local Mode doesn't refuse it.
  expect(resolveMobileProviderRoute).toHaveBeenCalledWith('agent', route, false, true);
  expect(fetch).not.toHaveBeenCalled();
});

it('does not fall back to Cloud when policy or provider execution fails', async () => {
  jest.mocked(resolveMobileProviderRoute).mockRejectedValueOnce(new Error('policy denied'));
  await expect(streamAgentText({ messages: [{ role: 'user', content: 'write' }] })).rejects.toThrow(
    'policy denied',
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects unsupported local composition without a remote request', async () => {
  jest.mocked(getInferenceSelection).mockReturnValue({ mode: 'local' });
  await expect(streamAgentText({ messages: [{ role: 'user', content: 'write' }] })).rejects.toThrow(
    'On-device keyboard composition',
  );
  expect(processProviderText).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('requires a system prompt for direct provider composition', async () => {
  await expect(
    streamAgentText({ messages: [{ role: 'user', content: 'write' }], inferenceRoute: route }),
  ).rejects.toThrow('Keyboard composition requires a system prompt.');
  expect(processProviderText).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('removes thinking blocks from a direct provider draft', async () => {
  jest
    .mocked(processProviderText)
    .mockResolvedValue({ text: '<think>plan</think>\nFinal draft<think>more', model: 'm' });
  await expect(
    streamAgentText({ messages: [{ role: 'user', content: 'write' }], systemPrompt: 'Compose.' }),
  ).resolves.toBe('Final draft');
});

it('fails a direct provider draft that was only thinking instead of returning nothing', async () => {
  jest.mocked(processProviderText).mockResolvedValue({ text: '<think>still planning', model: 'm' });
  await expect(
    streamAgentText({ messages: [{ role: 'user', content: 'write' }], systemPrompt: 'Compose.' }),
  ).rejects.toThrow('The provider returned no text. Try again.');
});

it('preserves multi-paragraph output across BYOK rewrites after stripping thinking blocks', async () => {
  jest.mocked(processProviderText).mockResolvedValue({
    text: '<think>edit all three paragraphs</think>\nParagraph one.\n\nParagraph two.\n\nParagraph three.',
    model: route.modelId,
  });
  const userMessage =
    'Instruction: Polish\n\n<selected_text>\nPara 1.\n\nPara 2.\n\nPara 3.\n</selected_text>';
  await expect(
    streamAgentText({
      messages: [{ role: 'user', content: userMessage }],
      systemPrompt: 'Edit all paragraphs.',
      inferenceRoute: route,
    }),
  ).resolves.toBe('Paragraph one.\n\nParagraph two.\n\nParagraph three.');
  expect(processProviderText).toHaveBeenCalledWith(
    expect.objectContaining({
      route,
      text: userMessage,
      systemPrompt: 'Edit all paragraphs.',
    }),
  );
});
