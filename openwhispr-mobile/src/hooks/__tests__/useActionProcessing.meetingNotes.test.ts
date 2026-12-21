/**
 * What a notes run does with its reply: a marker or a blank reply saves nothing, a short meeting
 * still reaches the model, which decides, and a meeting's default notes written on this iPhone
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
const MEMO = 'Remind me to call the dentist on Friday and move the car before street cleaning.';
const THAI_MEETING = 'เราตกลงเลื่อนการเปิดตัวไปวันศุกร์ และสมชายจะส่งงบประมาณพรุ่งนี้';

const callbacks = {
  onSuccess: jest.fn(),
  onNothingToSummarize: jest.fn(),
  onError: jest.fn(),
};

async function run(
  action: Action,
  options: RunActionOptions,
  transcript = 'Hello.',
): Promise<void> {
  const { result } = renderHook(() => useActionProcessing(callbacks));
  await act(async () => {
    await result.current.runAction(action, `Meeting transcript:\n[0:00] ${transcript}`, options);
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
  await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });

  expect(callbacks.onSuccess).toHaveBeenCalledWith(
    'The team agreed to ship Friday.',
    'Write notes.',
    'Ship Friday',
  );
  expect(callbacks.onNothingToSummarize).not.toHaveBeenCalled();
});

it('writes no summary and no title for a marker reply', async () => {
  mockProcessText.mockResolvedValue({ text: '**NOTHING_TO_SUMMARIZE**', model: 'cloud' });

  await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });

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

it.each([
  ['a 15-word memo', MEMO],
  ['a short Thai meeting', THAI_MEETING],
  ['a greeting', 'Hello? Can you hear me?'],
])(
  'sends %s to the model, which decides whether there is anything to summarize',
  async (_, text) => {
    await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 }, text);

    expect(mockProcessText).toHaveBeenCalledTimes(1);
    expect(mockProcessText.mock.calls[0][0].text).toContain(text);
    expect(callbacks.onSuccess).toHaveBeenCalled();
    expect(callbacks.onNothingToSummarize).not.toHaveBeenCalled();
  },
);

describe('a custom action on a meeting', () => {
  it('gets its own prompt, without the summary wrapper or the marker rule', async () => {
    await run(CUSTOM_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });

    const { systemPrompt } = mockProcessText.mock.calls[0][0];
    expect(systemPrompt).toContain('You are a note enhancement assistant.');
    expect(systemPrompt).not.toContain('meeting notes assistant');
    expect(systemPrompt).not.toContain('NOTHING_TO_SUMMARIZE');
    expect(systemPrompt.endsWith('Instructions: List the risks.')).toBe(true);
  });

  it('keeps a reply that is the marker text, since nothing asked for the marker', async () => {
    mockProcessText.mockResolvedValue({ text: 'NOTHING_TO_SUMMARIZE', model: 'cloud' });

    await run(CUSTOM_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });

    expect(callbacks.onNothingToSummarize).not.toHaveBeenCalled();
    expect(callbacks.onSuccess).toHaveBeenCalledWith(
      'NOTHING_TO_SUMMARIZE',
      'List the risks.',
      'Ship Friday',
    );
  });

  it('gives the default action the meeting wrapper', async () => {
    await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });

    const { systemPrompt } = mockProcessText.mock.calls[0][0];
    expect(systemPrompt).toContain('You are a professional meeting notes assistant.');
    expect(systemPrompt).toContain('NOTHING_TO_SUMMARIZE');
  });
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
      meetingNoteId: 7,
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
      meetingNoteId: 7,
    });
    await run(DEFAULT_ACTION, { inputKind: 'plain-note' });

    expect(mockGenerateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(mockProcessText).toHaveBeenCalledTimes(2);
  });

  it('leaves the request to the usual route when Apple Intelligence is not ready', async () => {
    mockReadiness.mockResolvedValue({ status: 'unavailable' });

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meetingNoteId: 7,
    });

    expect(mockGenerateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(mockProcessText).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 15-word memo', MEMO],
    ['a short Thai meeting', THAI_MEETING],
  ])('writes notes for %s', async (_, text) => {
    await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 }, text);

    expect(mockGenerateLocalMeetingNotes).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).toHaveBeenCalled();
    expect(callbacks.onNothingToSummarize).not.toHaveBeenCalled();
  });

  it('records nothing to summarize only for the marker, and fails a run that wrote nothing', async () => {
    mockGenerateLocalMeetingNotes.mockResolvedValue('NOTHING_TO_SUMMARIZE');
    await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });
    expect(callbacks.onNothingToSummarize).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).not.toHaveBeenCalled();

    mockGenerateLocalMeetingNotes.mockResolvedValue('');
    await run(DEFAULT_ACTION, { inputKind: 'meeting-transcript', meetingNoteId: 7 });
    expect(callbacks.onNothingToSummarize).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledWith(
      'The model returned no text. Please try again.',
      expect.any(Error),
    );
  });

  it('fails a chunked run that fails, unless the user allowed the cloud once', async () => {
    mockGenerateLocalMeetingNotes.mockRejectedValue(new Error('Model looped'));

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meetingNoteId: 7,
    });
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledWith('Model looped', expect.any(Error));

    await run(DEFAULT_ACTION, {
      inputKind: 'meeting-transcript',
      meetingNoteId: 7,
      routing: { allowCloudFallback: true },
    });
    expect(mockProcessText).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).toHaveBeenCalled();
  });
});
