import { retryLines, type SavedLine } from '../liveSpeakers/retrySpeakers';

const line = (text: string, startMs: number, endMs: number, speakerLabel: string | null) =>
  ({ text, startMs, endMs, speakerLabel }) as SavedLine;

/** What a retry would save: text, label and time of each line. */
const saved = (lines: ReturnType<typeof retryLines>) =>
  lines.utterances.map((utterance) => ({
    text: utterance.text,
    label: lines.result.labels[utterance.itemId] ?? null,
    startMs: utterance.startMs,
    endMs: utterance.endMs,
  }));

describe('a retry with the provider’s speaker turns (Deepgram, AssemblyAI)', () => {
  it('gives each provider speaker the saved label it overlaps most, so names stay', () => {
    const lines = retryLines({
      noteId: 7,
      text: 'unused',
      durationMs: 10000,
      turns: [
        { text: 'What does it cost?', startMs: 0, endMs: 2000, speaker: '0' },
        { text: 'Twelve a month.', startMs: 2500, endMs: 4000, speaker: '1' },
        { text: 'And for teams?', startMs: 4200, endMs: 6000, speaker: '0' },
      ],
      saved: [
        line('What does it cost?', 100, 1900, 'speaker_2'),
        line('Twelve', 2600, 3500, 'speaker_3'),
      ],
      knownLabels: ['speaker_2', 'speaker_3'],
    });
    expect(saved(lines).map(({ text, label }) => [text, label])).toEqual([
      ['What does it cost?', 'speaker_2'],
      ['Twelve a month.', 'speaker_3'],
      ['And for teams?', 'speaker_2'],
    ]);
    expect(lines.result.providerLabelled).toBe(true);
    expect(lines.result.spans[lines.utterances[1].itemId]).toMatchObject({
      startMs: 2500,
      endMs: 4000,
      providerSpeaker: '1',
      estimated: false,
    });
  });

  it('gives a speaker only the retry heard a label no speaker row has used', () => {
    const lines = retryLines({
      noteId: 7,
      text: 'unused',
      durationMs: 6000,
      turns: [
        { text: 'Hello.', startMs: 0, endMs: 1000, speaker: 'A' },
        { text: 'Hi, I joined late.', startMs: 3000, endMs: 5000, speaker: 'B' },
      ],
      saved: [line('Hello.', 0, 1000, 'speaker_0')],
      knownLabels: ['speaker_0', 'speaker_4'],
    });
    expect(Object.values(lines.result.labels)).toEqual(['speaker_0', 'speaker_5']);
  });
});

describe('a retry sent in 2-minute parts (a long meeting on an OpenAI key)', () => {
  it('matches each part’s speakers on their own and leaves the unmatched ones to the pass', () => {
    const lines = retryLines({
      noteId: 7,
      text: 'unused',
      durationMs: 240000,
      turnsInParts: true,
      turns: [
        { text: 'First half, me.', startMs: 1000, endMs: 5000, speaker: '0:A' },
        { text: 'First half, you.', startMs: 6000, endMs: 9000, speaker: '0:B' },
        // The next part calls the same two people A and B again, the other way round.
        { text: 'Second half, you.', startMs: 121000, endMs: 125000, speaker: '1:A' },
        { text: 'Second half, me.', startMs: 126000, endMs: 129000, speaker: '1:B' },
        {
          text: 'Someone the live transcript missed.',
          startMs: 130000,
          endMs: 133000,
          speaker: '1:C',
        },
      ],
      saved: [
        line('First half, me.', 1000, 5000, 'speaker_1'),
        line('First half, you.', 6000, 9000, 'speaker_2'),
        line('Second half, you.', 121000, 125000, 'speaker_2'),
        line('Second half, me.', 126000, 129000, 'speaker_1'),
      ],
    });
    expect(Object.values(lines.result.labels)).toEqual([
      'speaker_1',
      'speaker_2',
      'speaker_2',
      'speaker_1',
    ]);
    expect(lines.result.labels[lines.utterances[4].itemId]).toBeUndefined();
    expect(lines.result.providerLabelled).toBe(false);
  });
});

describe('a retry with text only (Cloud, OpenAI, Gemini)', () => {
  const live = [
    line('So what does the plan cost?', 0, 3000, 'speaker_1'),
    line('Twelve dollars a month per seat.', 3500, 6000, 'speaker_2'),
    // The network dropped here; the live transcript lost about ten seconds.
    line('Great, send me the invoice.', 18000, 20000, 'speaker_1'),
    line('Will do.', 20500, 21500, 'speaker_2'),
  ];

  it('keeps the saved speakers and times, and leaves what only the retry heard unlabelled between them', () => {
    const lines = retryLines({
      noteId: 3,
      text:
        'So what does the plan cost? Twelve dollars a month per seat. The annual plan is cheaper ' +
        'and the team plan adds the admin console. Great, send me the invoice. Will do.',
      durationMs: 0,
      saved: live,
    });
    expect(saved(lines)).toEqual([
      { text: 'So what does the plan cost?', label: 'speaker_1', startMs: 0, endMs: 3000 },
      { text: 'Twelve dollars a month per seat.', label: 'speaker_2', startMs: 3500, endMs: 6000 },
      {
        text: 'The annual plan is cheaper and the team plan adds the admin console.',
        label: null,
        startMs: 6000,
        endMs: 18000,
      },
      { text: 'Great, send me the invoice.', label: 'speaker_1', startMs: 18000, endMs: 20000 },
      { text: 'Will do.', label: 'speaker_2', startMs: 20500, endMs: 21500 },
    ]);
    expect(lines.result.providerLabelled).toBe(false);
    expect(lines.result.spans[lines.utterances[2].itemId].estimated).toBe(true);
  });

  it('joins neighbouring sentences of one speaker into one line, as live lines are', () => {
    const lines = retryLines({
      noteId: 3,
      text: 'One. Two. Three.',
      durationMs: 3000,
      saved: [line('One. Two.', 0, 2000, 'speaker_0'), line('Three.', 2000, 3000, 'speaker_0')],
    });
    expect(saved(lines)).toEqual([
      { text: 'One. Two. Three.', label: 'speaker_0', startMs: 0, endMs: 3000 },
    ]);
  });

  it('runs a stretch only the retry heard to the end of the recording', () => {
    const lines = retryLines({
      noteId: 3,
      text: 'Hello there. We lost you for a while.',
      durationMs: 9000,
      saved: [line('Hello there.', 0, 1000, 'speaker_0')],
    });
    expect(saved(lines)[1]).toEqual({
      text: 'We lost you for a while.',
      label: null,
      startMs: 1000,
      endMs: 9000,
    });
  });

  it('saves one unlabelled line when nothing was saved before (Keep only the audio)', () => {
    const lines = retryLines({ noteId: 3, text: ' All of it. ', durationMs: 23000, saved: [] });
    expect(saved(lines)).toEqual([{ text: 'All of it.', label: null, startMs: 0, endMs: 23000 }]);
    expect(lines.result.labels).toEqual({});
  });
});
