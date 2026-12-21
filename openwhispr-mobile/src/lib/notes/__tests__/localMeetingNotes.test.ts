jest.mock('@/lib/appleLLM', () => ({
  AppleLLM: {
    generateMeetingNotes: jest.fn(),
  },
}));

jest.mock('@/data', () => ({
  notesRepository: {
    getNoteById: jest.fn(),
    getSegments: jest.fn(),
    getSpeakers: jest.fn(),
    getActions: jest.fn(),
  },
}));

jest.mock('@/lib/localReasoning', () => ({
  LOCAL_OUTPUT_TOKEN_RESERVE: 900,
  countLocalInputTokens: jest.fn(async () => 700),
  fitsLocalReasoningBudget: jest.fn(async () => true),
  getLocalInputTokenBudget: jest.fn(() => 2896),
  getLocalReasoningReadiness: jest.fn(async () => ({
    status: 'ready',
    contextSize: 4096,
    tokenCounting: true,
  })),
  isLocalContextLimitError: (error: unknown) =>
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'APPLE_LLM_CONTEXT_LIMIT',
  isLocalOutputLimitError: (error: unknown) =>
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'APPLE_LLM_OUTPUT_LIMIT',
  toLocalReasoningError: (error: unknown) => error,
}));

import {
  generateLocalMeetingNotes,
  mergeStructuredMeetingNotes,
  renderStructuredMeetingNotesToMarkdown,
} from '../localMeetingNotes';
import { AppleLLM } from '@/lib/appleLLM';
import { notesRepository } from '@/data';
import {
  countLocalInputTokens,
  fitsLocalReasoningBudget,
  getLocalInputTokenBudget,
} from '@/lib/localReasoning';

const mockGenerateMeetingNotes = AppleLLM.generateMeetingNotes as jest.Mock;
const mockGetNoteById = notesRepository.getNoteById as jest.Mock;
const mockGetSegments = notesRepository.getSegments as jest.Mock;
const mockGetSpeakers = notesRepository.getSpeakers as jest.Mock;
const mockGetActions = notesRepository.getActions as jest.Mock;
const mockFitsBudget = fitsLocalReasoningBudget as jest.Mock;
const mockGetInputBudget = getLocalInputTokenBudget as jest.Mock;
const mockCountInputTokens = countLocalInputTokens as jest.Mock;

const outputLimit = (): Error =>
  Object.assign(new Error('decodingFailure'), { code: 'APPLE_LLM_OUTPUT_LIMIT' });

const partialNotes = (summary: string, decisions: string[] = []) => ({
  summary,
  keyDiscussionPoints: [],
  decisions,
  actionItems: [],
  followUps: [],
});

const segmentsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: 100 + index,
    noteId: 7,
    startMs: index * 60_000,
    endMs: index * 60_000 + 2000,
    text: `Line ${index} about the launch plan.`,
    // Alternating speakers, since one speaker's consecutive segments read as one line.
    speakerLabel: `speaker_${index % 2}`,
    sortOrder: index,
  }));

const meetingNote = {
  id: 7,
  title: 'Planning',
  content: '',
  noteType: 'meeting',
  calendarEventId: null,
  participants: null,
  deletedAt: null,
};

const speaker = {
  id: 10,
  noteId: 7,
  speakerLabel: 'speaker_0',
  displayName: null,
  sortOrder: 0,
  speakerStatus: 'provisional',
  color: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerateMeetingNotes.mockReset();
  mockFitsBudget.mockResolvedValue(true);
  mockGetInputBudget.mockReturnValue(2896);
  mockCountInputTokens.mockResolvedValue(700);
  mockGetNoteById.mockReturnValue(meetingNote);
  mockGetSegments.mockReturnValue([
    {
      id: 20,
      noteId: 7,
      startMs: 0,
      endMs: 2000,
      text: 'We need to ship the onboarding fix before launch and confirm Alice owns the checklist.',
      speakerLabel: 'speaker_0',
      sortOrder: 0,
    },
  ]);
  mockGetSpeakers.mockReturnValue([speaker]);
  mockGetActions.mockReturnValue([]);
});

describe('local meeting notes', () => {
  it('renders structured notes to markdown sections', () => {
    expect(
      renderStructuredMeetingNotesToMarkdown({
        summary: 'The team reviewed launch readiness.',
        keyDiscussionPoints: ['Onboarding is the main launch risk.'],
        decisions: ['Ship the onboarding fix first.'],
        actionItems: [{ text: 'Confirm the launch checklist.', owner: 'Alice' }],
        followUps: ['Review progress next week.'],
      }),
    ).toBe(
      [
        'The team reviewed launch readiness.',
        '## Key Discussion Points\n- Onboarding is the main launch risk.',
        '## Decisions Made\n- Ship the onboarding fix first.',
        '## Action Items\n- [ ] Alice: Confirm the launch checklist.',
        '## Follow-ups\n- Review progress next week.',
      ].join('\n\n'),
    );
  });

  it('splits and retries a chunk on local context-limit errors', async () => {
    mockGenerateMeetingNotes
      .mockRejectedValueOnce(
        Object.assign(new Error('too large'), { code: 'APPLE_LLM_CONTEXT_LIMIT' }),
      )
      .mockResolvedValueOnce({
        summary: 'First half',
        keyDiscussionPoints: ['Onboarding fix discussed.'],
        decisions: [],
        actionItems: [],
        followUps: [],
      })
      .mockResolvedValueOnce({
        summary: 'Second half',
        keyDiscussionPoints: [],
        decisions: ['Alice owns the checklist.'],
        actionItems: [{ text: 'Confirm the checklist.', owner: 'Alice' }],
        followUps: [],
      })
      .mockResolvedValueOnce({
        summary: 'Merged summary',
        keyDiscussionPoints: ['Onboarding fix discussed.'],
        decisions: ['Alice owns the checklist.'],
        actionItems: [{ text: 'Confirm the checklist.', owner: 'Alice' }],
        followUps: [],
      });

    await expect(generateLocalMeetingNotes(7)).resolves.toContain('Merged summary');
    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(4);
    expect(mockGenerateMeetingNotes.mock.calls[1][0].prompt).toContain('[0:00] Speaker 1:');
    expect(mockGenerateMeetingNotes.mock.calls[2][0].prompt).toContain(
      'Previous chunk summary for continuity:\nFirst half',
    );
  });

  it('omits unknown speaker labels from local meeting-note prompts', async () => {
    mockGetSegments.mockReturnValue([
      {
        id: 20,
        noteId: 7,
        startMs: 0,
        endMs: 2000,
        text: 'Ship the onboarding fix.',
        speakerLabel: null,
        sortOrder: 0,
      },
    ]);
    mockGetSpeakers.mockReturnValue([]);
    mockGenerateMeetingNotes.mockResolvedValue({
      summary: 'The onboarding fix needs to ship.',
      keyDiscussionPoints: [],
      decisions: [],
      actionItems: [{ text: 'Ship the onboarding fix.', owner: null }],
      followUps: [],
    });

    await generateLocalMeetingNotes(7);

    expect(mockGenerateMeetingNotes.mock.calls[0][0].prompt).toContain(
      'Meeting transcript:\n[0:00] Ship the onboarding fix.',
    );
    expect(mockGenerateMeetingNotes.mock.calls[0][0].prompt).not.toContain('Unknown speaker');
  });

  // Guided generation cut off by the output cap can't be decoded (FoundationModels'
  // decodingFailure), which the native module reports as APPLE_LLM_OUTPUT_LIMIT.
  it('halves a chunk whose notes run past the output cap and retries it', async () => {
    mockGetSegments.mockReturnValue(segmentsOf(2));
    mockGenerateMeetingNotes
      .mockRejectedValueOnce(outputLimit())
      .mockResolvedValueOnce(partialNotes('First half'))
      .mockResolvedValueOnce(partialNotes('Second half'))
      .mockResolvedValueOnce(partialNotes('Merged summary'));

    await expect(generateLocalMeetingNotes(7)).resolves.toContain('Merged summary');
    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(4);
    expect(mockGenerateMeetingNotes.mock.calls[1][0].prompt).toContain('Line 0');
    expect(mockGenerateMeetingNotes.mock.calls[1][0].prompt).not.toContain('Line 1');
    expect(mockGenerateMeetingNotes.mock.calls[2][0].prompt).toContain('Line 1');
  });

  it('does not split one line by words when its notes run past the output cap', async () => {
    mockGenerateMeetingNotes.mockRejectedValue(outputLimit());

    await expect(generateLocalMeetingNotes(7)).rejects.toMatchObject({
      code: 'APPLE_LLM_OUTPUT_LIMIT',
    });
    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(1);
  });

  it('stops halving a chunk whose notes keep running past the output cap', async () => {
    mockGetSegments.mockReturnValue(segmentsOf(8));
    mockGenerateMeetingNotes.mockRejectedValue(outputLimit());

    await expect(generateLocalMeetingNotes(7)).rejects.toMatchObject({
      code: 'APPLE_LLM_OUTPUT_LIMIT',
    });
    // The chunk, its first half, then that half's first quarter, which ends the note.
    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(3);
  });

  it('merges partial notes by hand when the merged notes run past the output cap', async () => {
    mockGetSegments.mockReturnValue(segmentsOf(2));
    mockFitsBudget.mockImplementation(
      async ({ prompt }: { prompt: string }) =>
        // One line per chunk, so the transcript maps in two runs; the merge prompt fits.
        prompt.includes('Merge these') || !(prompt.includes('Line 0') && prompt.includes('Line 1')),
    );
    mockGenerateMeetingNotes
      .mockResolvedValueOnce(partialNotes('First chunk.', ['Ship Friday.']))
      .mockResolvedValueOnce(partialNotes('Second chunk.', ['Alice owns QA.']))
      .mockRejectedValueOnce(outputLimit());

    const markdown = await generateLocalMeetingNotes(7);

    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(3);
    expect(markdown).toContain('First chunk. Second chunk.');
    expect(markdown).toContain('- Ship Friday.\n- Alice owns QA.');
  });

  it.each([
    [2896, 2896],
    [6992, 2896],
  ])("caps a merge at iOS 26's input budget (budget %i)", async (inputBudget, mergeBudget) => {
    mockGetInputBudget.mockReturnValue(inputBudget);
    mockGetSegments.mockReturnValue(segmentsOf(2));
    mockFitsBudget.mockImplementation(
      async ({ prompt }: { prompt: string }) =>
        prompt.includes('Merge these') || !(prompt.includes('Line 0') && prompt.includes('Line 1')),
    );
    mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

    await generateLocalMeetingNotes(7);

    expect(mockFitsBudget).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Merge these'),
        budget: mergeBudget,
      }),
    );
  });

  it.each([
    // The default instructions leave a chunk of about 2,000 tokens, whatever the context.
    [2896, 700, 2000],
    [6992, 700, 2000],
    // Long raw notes or instructions don't take the transcript's room.
    [6992, 1600, 2900],
    // The input budget still caps a chunk.
    [2896, 2000, 2896],
  ])(
    'limits each chunk to the transcript the output cap allows (budget %i, overhead %i)',
    async (inputBudget, overhead, chunkBudget) => {
      mockGetInputBudget.mockReturnValue(inputBudget);
      mockCountInputTokens.mockResolvedValue(overhead);
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

      await generateLocalMeetingNotes(7);

      expect(mockCountInputTokens).toHaveBeenCalledWith({
        instructions: expect.any(String),
        prompt: '',
      });
      expect(mockFitsBudget).toHaveBeenCalledWith(expect.objectContaining({ budget: chunkBudget }));
    },
  );

  it('keeps lines whole when the instructions and raw notes alone fill a chunk', async () => {
    mockGetSegments.mockReturnValue([
      { ...segmentsOf(1)[0], text: Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ') },
    ]);
    mockCountInputTokens.mockResolvedValue(3000);
    mockFitsBudget.mockResolvedValue(false);
    mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

    await generateLocalMeetingNotes(7);

    expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(1);
    expect(mockGenerateMeetingNotes.mock.calls[0][0].prompt).toContain('w0 w1');
  });

  // One speaker's consecutive segments are one line, so a long monologue is a single line.
  it('splits one line too long for a chunk by words', async () => {
    const words = Array.from({ length: 40 }, (_, index) => `w${index}`);
    mockGetSegments.mockReturnValue([{ ...segmentsOf(1)[0], text: words.join(' ') }]);
    const wordsIn = (prompt: string): string[] => prompt.match(/\bw\d+\b/g) ?? [];
    mockFitsBudget.mockImplementation(
      async ({ prompt }: { prompt: string }) => wordsIn(prompt).length <= 10,
    );
    mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

    await generateLocalMeetingNotes(7);

    const mapPrompts = mockGenerateMeetingNotes.mock.calls
      .map(([request]) => request.prompt as string)
      .filter((prompt) => !prompt.includes('Merge these'));
    expect(mapPrompts).toHaveLength(4);
    expect(mapPrompts.flatMap(wordsIn)).toEqual(words);
  });

  // Each chunk reports the action items it heard, so one raised early and confirmed later repeats.
  it('merges duplicate action items by normalized text, one per owner', () => {
    const withItems = (actionItems: { text: string; owner: string | null }[]) => ({
      ...partialNotes(''),
      actionItems,
    });

    expect(
      mergeStructuredMeetingNotes([
        withItems([
          { text: 'Send the revised proposal.', owner: null },
          { text: 'Book the venue', owner: 'Alice' },
        ]),
        withItems([
          { text: '  send the  revised proposal ', owner: 'Dana' },
          { text: 'Book the venue!', owner: 'Bob' },
          { text: 'Send the revised budget', owner: null },
        ]),
      ]).actionItems,
    ).toEqual([
      { text: 'Send the revised proposal.', owner: 'Dana' },
      { text: 'Book the venue', owner: 'Alice' },
      { text: 'Book the venue!', owner: 'Bob' },
      { text: 'Send the revised budget', owner: null },
    ]);
  });

  describe('chunked runs', () => {
    const onePerChunk = async ({ prompt }: { prompt: string }): Promise<boolean> =>
      prompt.includes('Merge these') || (prompt.match(/Line \d+/g) ?? []).length <= 1;
    const mapPrompts = (): string[] =>
      mockGenerateMeetingNotes.mock.calls
        .map(([request]) => request.prompt as string)
        .filter((prompt) => !prompt.includes('Merge these'));

    it("sends the user's raw notes with the first chunk only", async () => {
      mockGetNoteById.mockReturnValue({ ...meetingNote, content: 'Renewal is due in March.' });
      mockGetSegments.mockReturnValue(segmentsOf(3));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

      await generateLocalMeetingNotes(7);

      const prompts = mapPrompts();
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toContain(
        'Raw notes captured during the meeting:\nRenewal is due in March.',
      );
      expect(prompts[1]).not.toContain('Renewal is due in March.');
      expect(prompts[2]).not.toContain('Renewal is due in March.');
    });

    it('keeps the raw notes with the first half when the first chunk is halved', async () => {
      mockGetNoteById.mockReturnValue({ ...meetingNote, content: 'Renewal is due in March.' });
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockGenerateMeetingNotes
        .mockRejectedValueOnce(outputLimit())
        .mockResolvedValue(partialNotes('Notes'));

      await generateLocalMeetingNotes(7);

      const [whole, firstHalf, secondHalf] = mapPrompts();
      expect(whole).toContain('Renewal is due in March.');
      expect(firstHalf).toContain('Renewal is due in March.');
      expect(secondHalf).not.toContain('Renewal is due in March.');
    });

    it('measures later chunks without the raw notes', async () => {
      mockGetNoteById.mockReturnValue({ ...meetingNote, content: 'Renewal is due in March.' });
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockGetInputBudget.mockReturnValue(6992);
      mockCountInputTokens.mockImplementation(async ({ prompt }: { prompt: string }) =>
        prompt.includes('Renewal') ? 1000 : 700,
      );
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));

      await generateLocalMeetingNotes(7);

      const chunkBudgets = mockFitsBudget.mock.calls
        .map(([request]) => request as { prompt: string; budget: number })
        .filter(({ prompt }) => prompt.includes('Line'))
        .map(({ prompt, budget }) => [prompt.includes('Renewal'), budget]);
      expect(chunkBudgets).toEqual([
        [true, 2300],
        [true, 2300],
        [false, 2000],
      ]);
    });

    it('leaves a chunk with nothing to summarize out of the notes', async () => {
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes
        .mockResolvedValueOnce(partialNotes('NOTHING_TO_SUMMARIZE'))
        .mockResolvedValueOnce(partialNotes('The team agreed to ship Friday.', ['Ship Friday.']));

      const markdown = await generateLocalMeetingNotes(7);

      expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(2);
      expect(mockGenerateMeetingNotes.mock.calls[1][0].prompt).not.toContain(
        'Previous chunk summary',
      );
      expect(markdown).toBe('The team agreed to ship Friday.\n\n## Decisions Made\n- Ship Friday.');
    });

    it('answers with the marker when no chunk had anything to summarize', async () => {
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes('**NOTHING_TO_SUMMARIZE**'));

      await expect(generateLocalMeetingNotes(7)).resolves.toBe('NOTHING_TO_SUMMARIZE');
      expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(2);
    });

    it('answers with no text, a failed run, when every chunk came back empty', async () => {
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes(''));

      await expect(generateLocalMeetingNotes(7)).resolves.toBe('');
      expect(mockGenerateMeetingNotes).toHaveBeenCalledTimes(2);
    });

    it('does not take one marker as the answer for a chunk that came back empty', async () => {
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes
        .mockResolvedValueOnce(partialNotes('NOTHING_TO_SUMMARIZE'))
        .mockResolvedValueOnce(partialNotes(''));

      await expect(generateLocalMeetingNotes(7)).resolves.toBe('');
    });

    it('merges by hand when the merge answers that there is nothing to summarize', async () => {
      mockGetSegments.mockReturnValue(segmentsOf(2));
      mockFitsBudget.mockImplementation(onePerChunk);
      mockGenerateMeetingNotes
        .mockResolvedValueOnce(partialNotes('First chunk.', ['Ship Friday.']))
        .mockResolvedValueOnce(partialNotes('Second chunk.', ['Alice owns QA.']))
        .mockResolvedValueOnce(partialNotes('NOTHING_TO_SUMMARIZE'));

      const markdown = await generateLocalMeetingNotes(7);

      expect(markdown).toContain('First chunk. Second chunk.');
      expect(markdown).toContain('- Ship Friday.\n- Alice owns QA.');
    });
  });

  describe('dictionary', () => {
    const tiers = [['Piha'], ['Gizmo'], []];
    const instructionsSent = (): string =>
      mockGenerateMeetingNotes.mock.calls[0][0].instructions as string;

    beforeEach(() => {
      mockGenerateMeetingNotes.mockResolvedValue(partialNotes('Notes'));
    });

    it('adds the personal and shared words to the instructions', async () => {
      await generateLocalMeetingNotes(7, { dictionaryTiers: tiers });

      expect(instructionsSent()).toContain(
        'Custom Dictionary (use these exact spellings when they appear in the text): Piha',
      );
      expect(instructionsSent()).toContain('Shared team dictionary');
      expect(instructionsSent()).toContain('"Gizmo"');
      // The words ride only while a full chunk of transcript still fits beside them.
      expect(mockFitsBudget).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: '', budget: 2896 - 1300 }),
      );
    });

    it('drops the shared words, then every word, rather than squeeze the transcript', async () => {
      mockFitsBudget.mockImplementation(
        async ({ instructions, prompt }: { instructions: string; prompt: string }) =>
          prompt !== '' || !instructions.includes('Shared team dictionary'),
      );
      await generateLocalMeetingNotes(7, { dictionaryTiers: tiers });
      expect(instructionsSent()).toContain('Custom Dictionary');
      expect(instructionsSent()).not.toContain('Shared team dictionary');

      mockGenerateMeetingNotes.mockClear();
      mockFitsBudget.mockImplementation(
        async ({ instructions, prompt }: { instructions: string; prompt: string }) =>
          prompt !== '' || !instructions.includes('Dictionary'),
      );
      await generateLocalMeetingNotes(7, { dictionaryTiers: tiers });
      expect(instructionsSent()).not.toContain('Dictionary');
    });

    it('asks nothing about the dictionary when there is none', async () => {
      await generateLocalMeetingNotes(7);

      expect(instructionsSent()).not.toContain('Dictionary');
      expect(mockFitsBudget).not.toHaveBeenCalledWith(expect.objectContaining({ prompt: '' }));
    });
  });
});
