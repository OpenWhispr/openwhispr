/**
 * What a notes run does with its reply: a marker or a blank reply saves nothing, a meeting too
 * short to summarize never reaches a model, and a meeting's default notes written on this iPhone
 * take the chunked path.
 */
import { act, renderHook } from '@testing-library/react-native';
import { useActionProcessing, type RunActionOptions } from '../useActionProcessing';
import type { Action } from '@/data';

const mockProcessText = jest.fn();
const mockResolvePlacement = jest.fn();
jest.mock('@/services/reasoning/ReasoningService', () => ({
  ReasoningService: { processText: (...args: unknown[]) => mockProcessText(...args) },
  resolveReasoningPlacement: (...args: unknown[]) => mockResolvePlacement(...args),
}));
const mockGenerateLocalMeetingNotes = jest.fn();
jest.mock('@/lib/notes/localMeetingNotes', () => ({
  generateLocalMeetingNotes: (...args: unknown[]) => mockGenerateLocalMeetingNotes(...args),
}));
const mockReadiness = jest.fn();
jest.mock('@/lib/localReasoning', () => ({
  getLocalReasoningReadiness: () => mockReadiness(),
}));
jest.mock('@/lib/onDeviceDictionary', () => ({
  fitDictionaryOnDevice: jest.fn(async () => ({ personal: [], shared: [] })),
}));
const mockGenerateTitle = jest.fn();
jest.mock('@/utils/generateTitle', () => ({
  generateNoteTitle: (...args: unknown[]) => mockGenerateTitle(...args),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: { autoGenerateNoteTitle: true } }) },
}));

const DEFAULT_ACTION = { name: 'Generate Notes', prompt: 'Write notes.', isDefault: 1 } as Action;
const CUSTOM_ACTION = { name: 'Risks', prompt: 'List the risks.', isDefault: 0 } as Action;
const LONG_TRANSCRIPT = Array.from({ length: 30 }, (_, index) => `word${index}`).join(' ');
const meeting = (transcriptText: string, rawNotes = ''): RunActionOptions['meeting'] => ({
  noteId: 7,
  transcriptText,
  rawNotes,
});

const callbacks = {
  onSuccess: jest.fn(),
  onNothingToSummarize: jest.fn(),
  onError: jest.fn(),
};

async function run(action: Action, options: RunActionOptions): Promise<void> {
  const { result } = renderHook(() => useActionProcessing(callbacks));
  await act(async () => {
    await result.current.runAction(action, 'Meeting transcript:\n[0:00] Hello.', options);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockResolvePlacement.mockReturnValue({ localRequired: false });
  mockReadiness.mockResolvedValue({ status: 'ready' });
  mockProcessText.mockResolvedValue({ text: 'The team agreed to ship Friday.', model: 'cloud' });
  mockGenerateTitle.mockResolvedValue('Ship Friday');
});

it('saves a summary and its title', async () => {
  await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meeting: meeting(LONG_TRANSCRIPT) });

  expect(callbacks.onSuccess).toHaveBeenCalledWith(
    'The team agreed to ship Friday.',
    'Write notes.',
    'Ship Friday',
  );
  expect(callbacks.onNothingToSummarize).not.toHaveBeenCalled();
});

it('writes no summary and no title for a marker reply', async () => {
  mockProcessText.mockResolvedValue({ text: '**NOTHING_TO_SUMMARIZE**', model: 'cloud' });

  await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meeting: meeting(LONG_TRANSCRIPT) });

  expect(callbacks.onNothingToSummarize).toHaveBeenCalledTimes(1);
  expect(callbacks.onSuccess).not.toHaveBeenCalled();
  expect(callbacks.onError).not.toHaveBeenCalled();
  expect(mockGenerateTitle).not.toHaveBeenCalled();
});

it('reports a blank reply as a failure, never as the summary', async () => {
  mockProcessText.mockResolvedValue({ text: '  \n', model: 'cloud' });

  await run(CUSTOM_ACTION, { inputKind: 'plain-note' });

  expect(callbacks.onSuccess).not.toHaveBeenCalled();
  expect(callbacks.onError).toHaveBeenCalledWith(
    'The model returned no text. Please try again.',
    expect.any(Error),
  );
});

it('asks no model about a meeting too short to summarize', async () => {
  await run(DEFAULT_ACTION, {
    inputKind: 'meeting-transcript',
    meeting: meeting('Hello? Can you hear me?'),
  });

  expect(mockProcessText).not.toHaveBeenCalled();
  expect(mockGenerateLocalMeetingNotes).not.toHaveBeenCalled();
  expect(callbacks.onNothingToSummarize).toHaveBeenCalledTimes(1);
});

it("summarizes a short meeting that has the user's notes", async () => {
  await run(DEFAULT_ACTION, {
    inputKind: 'meeting-transcript',
    meeting: meeting('Hello? Can you hear me?', 'Renewal is due in March.'),
  });

  expect(mockProcessText).toHaveBeenCalledTimes(1);
  expect(callbacks.onSuccess).toHaveBeenCalled();
});

it('runs a custom action on a short meeting', async () => {
  await run(CUSTOM_ACTION, {
    inputKind: 'meeting-transcript',
    meeting: meeting('Hello? Can you hear me?'),
  });

  expect(mockProcessText).toHaveBeenCalledTimes(1);
});

describe('on this iPhone', () => {
  const tiers = [['Piha'], [], []];

  beforeEach(() => {
    mockResolvePlacement.mockReturnValue({ localRequired: true });
    mockGenerateLocalMeetingNotes.mockResolvedValue('Chunked notes.');
  });

  it("writes a meeting's default notes a chunk at a time", async () => {
    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meeting: meeting(LONG_TRANSCRIPT),
      dictionaryTiers: tiers,
    });

    expect(mockGenerateLocalMeetingNotes).toHaveBeenCalledWith(7, {
      actionPrompt: 'Write notes.',
      dictionaryTiers: tiers,
    });
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(callbacks.onSuccess).toHaveBeenCalledWith(
      'Chunked notes.',
      'Write notes.',
      'Ship Friday',
    );
  });

  it('keeps a custom action and a plain note on the single request', async () => {
    await run(CUSTOM_ACTION, {
      inputKind: 'meeting-transcript',
      meeting: meeting(LONG_TRANSCRIPT),
    });
    await run(DEFAULT_ACTION, { inputKind: 'plain-note' });

    expect(mockGenerateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(mockProcessText).toHaveBeenCalledTimes(2);
  });

  it('leaves the request to the usual route when Apple Intelligence is not ready', async () => {
    mockReadiness.mockResolvedValue({ status: 'unavailable' });

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meeting: meeting(LONG_TRANSCRIPT),
    });

    expect(mockGenerateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(mockProcessText).toHaveBeenCalledTimes(1);
  });

  it('fails a chunked run that fails, unless the user allowed the cloud once', async () => {
    mockGenerateLocalMeetingNotes.mockRejectedValue(new Error('Model looped'));

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meeting: meeting(LONG_TRANSCRIPT),
    });
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledWith('Model looped', expect.any(Error));

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meeting: meeting(LONG_TRANSCRIPT),
      routing: { allowCloudFallback: true },
    });
    expect(mockProcessText).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).toHaveBeenCalled();
  });
});
