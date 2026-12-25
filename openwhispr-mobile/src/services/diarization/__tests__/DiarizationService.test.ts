// src/services/diarization/__tests__/DiarizationService.test.ts
import { processMeeting, type DiarizationDeps } from '../DiarizationService';
import type { DiarizationResult } from '@/lib/diarization/diarizer';
import type { TranscriptionResponse } from '@/types';

const whisperResponse: TranscriptionResponse = {
  text: 'hello there hi',
  duration: 1,
  provider: 'local',
  segments: [
    { text: 'hello', t0: 0, t1: 60 }, // 0..600ms    -> speaker_0
    { text: 'there', t0: 70, t1: 200 }, // 700..2000ms -> speaker_0
    { text: 'hi', t0: 250, t1: 420 }, // 2500..4200ms -> speaker_1
  ],
};

const diarResult: DiarizationResult = {
  speakerCount: 2,
  segments: [
    { start: 0, end: 2.0, speakerId: 0 }, // 0..2000ms
    { start: 2.0, end: 4.5, speakerId: 1 }, // 2000..4500ms
  ],
  embeddings: { 0: [1, 0], 1: [0, 1] },
};

const makeDeps = (overrides: Partial<DiarizationDeps> = {}) => {
  const calls: {
    status: string[];
    seq: string[];
    diarizeArgs?: unknown[];
    segments?: unknown;
    speakers?: unknown;
  } = { status: [], seq: [] };
  const deps: DiarizationDeps = {
    transcribe: async () => whisperResponse,
    diarizer: {
      isAvailable: () => true,
      diarize: async (uri: string, n?: number) => {
        calls.diarizeArgs = [uri, n];
        return diarResult;
      },
    } as unknown as DiarizationDeps['diarizer'],
    repo: {
      getTranscriptionStatus: () => 'recording',
      getSpeakers: () => [],
      replaceSegments: (_id, segs) => {
        calls.segments = segs;
        calls.seq.push('replaceSegments');
      },
      upsertSpeakers: (_id, rows) => {
        calls.speakers = rows;
        calls.seq.push('upsertSpeakers');
      },
      updateSpeaker: () => undefined,
      setTranscriptionStatus: (_id, s) => {
        calls.status.push(s);
        calls.seq.push(`status:${s}`);
      },
    },
    ...overrides,
  };
  return { deps, calls };
};

describe('processMeeting', () => {
  it('drives status transcribing -> diarizing -> done', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    expect(calls.status).toEqual(['transcribing', 'diarizing', 'done']);
  });

  it('runs repo ops in the exact order: status -> status -> replaceSegments -> upsertSpeakers -> status', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    expect(calls.seq).toEqual([
      'status:transcribing',
      'status:diarizing',
      'replaceSegments',
      'upsertSpeakers',
      'status:done',
    ]);
  });

  it('passes the speaker-count hint to the diarizer', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 3 }, deps);
    expect(calls.diarizeArgs).toEqual(['file://m.wav', 3]);
  });

  it('caps automatic detection at 8 voices when no count hint is provided', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav' }, deps);
    expect(calls.diarizeArgs).toEqual(['file://m.wav', 8]);

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 0 }, deps);
    expect(calls.diarizeArgs).toEqual(['file://m.wav', 8]);
  });

  it('returns speaker embeddings keyed by persisted speaker labels', async () => {
    const { deps } = makeDeps();
    const result = await processMeeting(
      { noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 },
      deps,
    );

    expect(result.speakerEmbeddingsByLabel).toEqual({
      speaker_0: [1, 0],
      speaker_1: [0, 1],
    });
  });

  it('persists merged segments in MS with string speaker labels', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting(
      { noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2, minSegmentMs: 1500 },
      deps,
    );
    const segs = calls.segments as Array<{
      text: string;
      startMs: number;
      endMs: number;
      speakerLabel: string;
    }>;
    expect(segs).toEqual([
      { noteId: 1, text: 'hello there', startMs: 0, endMs: 2000, speakerLabel: 'speaker_0' },
      { noteId: 1, text: 'hi', startMs: 2500, endMs: 4200, speakerLabel: 'speaker_1' },
    ]);
  });

  it('inserts new speakers as provisional/unlocked (routed through speakerState)', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    const spk = calls.speakers as Array<{
      speakerLabel: string;
      speakerStatus: string;
      speakerLocked: number;
    }>;
    expect(spk.map((s) => s.speakerLabel).sort()).toEqual(['speaker_0', 'speaker_1']);
    expect(spk.every((s) => s.speakerStatus === 'provisional' && s.speakerLocked === 0)).toBe(true);
  });

  it('does NOT re-insert an existing locked speaker (preserves locks)', async () => {
    const { deps, calls } = makeDeps({
      repo: {
        getTranscriptionStatus: () => 'recording',
        getSpeakers: () => [
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          {
            id: 9,
            noteId: 1,
            speakerLabel: 'speaker_0',
            displayName: 'Alice',
            speakerStatus: 'locked',
            speakerLocked: 1,
          } as any,
        ],
        replaceSegments: () => undefined,
        upsertSpeakers: (_id, rows) => {
          calls.speakers = rows;
        },
        updateSpeaker: () => undefined,
        setTranscriptionStatus: (_id, s) => calls.status.push(s),
      },
    });
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    const spk = calls.speakers as Array<{ speakerLabel: string }>;
    expect(spk.map((s) => s.speakerLabel)).toEqual(['speaker_1']); // only the NEW speaker inserted
  });

  it('re-diarize from a terminal state: reads current status "done" and legally transitions done -> transcribing -> ... -> done', async () => {
    const { deps, calls } = makeDeps({
      repo: {
        getTranscriptionStatus: () => 'done',
        getSpeakers: () => [],
        replaceSegments: (_id, segs) => {
          calls.segments = segs;
          calls.seq.push('replaceSegments');
        },
        upsertSpeakers: (_id, rows) => {
          calls.speakers = rows;
          calls.seq.push('upsertSpeakers');
        },
        updateSpeaker: () => undefined,
        setTranscriptionStatus: (_id, s) => {
          calls.status.push(s);
          calls.seq.push(`status:${s}`);
        },
      },
    });
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    expect(calls.status).toEqual(['transcribing', 'diarizing', 'done']); // done->transcribing is a legal re-run
  });

  it('fails (no silent empty meeting) when transcription returns no word segments', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => ({ text: '', duration: 0, provider: 'local', segments: [] }),
    });
    await expect(processMeeting({ noteId: 1, wavUri: 'file://m.wav' }, deps)).rejects.toThrow(
      /word timestamps/,
    );
    expect(calls.status).toEqual(['transcribing', 'failed']);
    expect(calls.segments).toBeUndefined(); // never persisted an empty transcript
  });

  it('sets status failed, skips persistence, and rethrows when transcription throws', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => {
        throw new Error('whisper boom');
      },
    });
    await expect(processMeeting({ noteId: 1, wavUri: 'file://m.wav' }, deps)).rejects.toThrow(
      'whisper boom',
    );
    expect(calls.status).toEqual(['transcribing', 'failed']);
    expect(calls.segments).toBeUndefined(); // no partial persistence on failure
    expect(calls.seq).toEqual(['status:transcribing', 'status:failed']);
  });

  it('skipDiarization requests timestamps, groups word-level tokens into timestamped chunks, and never calls diarizer', async () => {
    const diarize = jest.fn();
    let receivedOpts: { wordTimestamps: boolean; segmentTimestamps?: boolean } | undefined;
    const { deps, calls } = makeDeps({
      transcribe: async (_uri, opts) => {
        receivedOpts = opts;
        return {
          text: 'Hello there. How are you?',
          duration: 5,
          provider: 'local',
          segments: [
            { text: 'Hello', t0: 0, t1: 40 },
            { text: 'there.', t0: 45, t1: 90 },
            { text: 'How', t0: 260, t1: 290 },
            { text: 'are', t0: 295, t1: 320 },
            { text: 'you?', t0: 325, t1: 370 },
          ],
        };
      },
      diarizer: {
        isAvailable: () => true,
        isModelDownloaded: async () => false,
        downloadModel: async () => undefined,
        deleteModel: async () => undefined,
        diarize,
      },
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(receivedOpts?.wordTimestamps).toBe(false);
    expect(receivedOpts?.segmentTimestamps).toBe(true);
    expect(diarize).not.toHaveBeenCalled();
    expect(calls.status).toEqual(['transcribing', 'done']);
    expect(calls.segments).toEqual([
      { noteId: 1, text: 'Hello there.', startMs: 0, endMs: 900, speakerLabel: null },
      { noteId: 1, text: 'How are you?', startMs: 2600, endMs: 3700, speakerLabel: null },
    ]);
  });

  it('shouldAbort skips persisting segments and status when the note was deleted mid-transcription', async () => {
    const { deps, calls } = makeDeps();
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', shouldAbort: () => true }, deps);
    expect(calls.status).toEqual(['transcribing']);
    expect(calls.segments).toBeUndefined();
  });

  it('starts cleanly when the note is already in transcribing status (e.g. queued call import)', async () => {
    const { deps, calls } = makeDeps({
      repo: {
        getTranscriptionStatus: () => 'transcribing',
        getSpeakers: () => [],
        replaceSegments: (_id, segs) => {
          calls.segments = segs;
          calls.seq.push('replaceSegments');
        },
        upsertSpeakers: (_id, rows) => {
          calls.speakers = rows;
          calls.seq.push('upsertSpeakers');
        },
        updateSpeaker: () => undefined,
        setTranscriptionStatus: (_id, s) => {
          calls.status.push(s);
          calls.seq.push(`status:${s}`);
        },
      },
    });
    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);
    expect(calls.status).toEqual(['diarizing', 'done']);
    expect(calls.seq).toEqual([
      'status:diarizing',
      'replaceSegments',
      'upsertSpeakers',
      'status:done',
    ]);
  });

  it('marks status failed if transcription throws when already starting in transcribing status', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => {
        throw new Error('local ASR failed');
      },
      repo: {
        getTranscriptionStatus: () => 'transcribing',
        getSpeakers: () => [],
        replaceSegments: () => undefined,
        upsertSpeakers: () => undefined,
        updateSpeaker: () => undefined,
        setTranscriptionStatus: (_id, s) => calls.status.push(s),
      },
    });
    await expect(processMeeting({ noteId: 1, wavUri: 'file://m.wav' }, deps)).rejects.toThrow(
      'local ASR failed',
    );
    expect(calls.status).toEqual(['failed']);
  });

  it('skipDiarization groups 2-3 word clips into a single segment instead of one row per word', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => ({
        text: 'Thank you kindly',
        duration: 2,
        provider: 'local',
        segments: [
          { text: 'Thank', t0: 0, t1: 30 },
          { text: 'you', t0: 35, t1: 60 },
          { text: 'kindly', t0: 65, t1: 110 },
        ],
      }),
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      { noteId: 1, text: 'Thank you kindly', startMs: 0, endMs: 1100, speakerLabel: null },
    ]);
  });

  it('skipDiarization resets segEndMs on chunk boundaries so overlapping timestamps do not leak from the prior chunk', async () => {
    // 35 words hit UNDIARIZED_MAX_WORDS so token 36 starts a new chunk. Give token 35 an endMs
    // slightly past token 36's endMs (overlapping token timestamps from ASR) to verify reset.
    const firstChunk = Array.from({ length: 35 }, (_, idx) => ({
      text: `w${idx}`,
      t0: idx * 20,
      t1: idx === 34 ? 900 : idx * 20 + 15, // last token ends at 9000ms
    }));
    const overlappingNext = { text: 'next', t0: 700, t1: 720 }; // 7000..7200ms (< 9000ms)
    const { deps, calls } = makeDeps({
      transcribe: async () => ({
        text: 'long clip',
        duration: 10,
        provider: 'local',
        segments: [...firstChunk, overlappingNext],
      }),
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      {
        noteId: 1,
        text: firstChunk.map((t) => t.text).join(' '),
        startMs: 0,
        endMs: 9000,
        speakerLabel: null,
      },
      {
        noteId: 1,
        text: 'next',
        startMs: 7000,
        endMs: 7200,
        speakerLabel: null,
      },
    ]);
  });

  it('skipDiarization preserves Whisper utterance-level segments without splitting words or corrupting contractions/CJK', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async (_uri, opts) => {
        expect(opts.wordTimestamps).toBe(false);
        expect(opts.segmentTimestamps).toBe(true);
        return {
          text: "I don't think that happened. 今日はありがとうございました。",
          duration: 6,
          provider: 'local',
          segments: [
            { text: " I don't think that happened.", t0: 0, t1: 280 },
            { text: ' 今日はありがとうございました。', t0: 320, t1: 580 },
          ],
        };
      },
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      {
        noteId: 1,
        text: "I don't think that happened.",
        startMs: 0,
        endMs: 2800,
        speakerLabel: null,
      },
      {
        noteId: 1,
        text: '今日はありがとうございました。',
        startMs: 3200,
        endMs: 5800,
        speakerLabel: null,
      },
    ]);
  });

  it('skipDiarization preserves pure-CJK Whisper multi-segment utterances with segmentGranularity: utterance without injecting spaces', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => ({
        text: '今日はお時間ありがとうございます。来週の予定を確認しましょう。',
        duration: 5,
        provider: 'local',
        segmentGranularity: 'utterance',
        segments: [
          { text: '今日はお時間ありがとうございます。', t0: 0, t1: 210 },
          { text: '来週の予定を確認しましょう。', t0: 230, t1: 450 },
        ],
      }),
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      {
        noteId: 1,
        text: '今日はお時間ありがとうございます。',
        startMs: 0,
        endMs: 2100,
        speakerLabel: null,
      },
      {
        noteId: 1,
        text: '来週の予定を確認しましょう。',
        startMs: 2300,
        endMs: 4500,
        speakerLabel: null,
      },
    ]);
  });

  it('skipDiarization preserves pure-CJK multi-segment utterances via fallback heuristic when segmentGranularity is omitted', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => ({
        text: '今天开会讨论发布计划明天再同步进度',
        duration: 4,
        provider: 'local',
        segments: [
          { text: '今天开会讨论发布计划', t0: 0, t1: 180 },
          { text: '明天再同步进度', t0: 195, t1: 350 },
        ],
      }),
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      {
        noteId: 1,
        text: '今天开会讨论发布计划',
        startMs: 0,
        endMs: 1800,
        speakerLabel: null,
      },
      {
        noteId: 1,
        text: '明天再同步进度',
        startMs: 1950,
        endMs: 3500,
        speakerLabel: null,
      },
    ]);
  });

  it('skipDiarization preserves short English utterance lists when segmentGranularity is utterance', async () => {
    const { deps, calls } = makeDeps({
      transcribe: async () => ({
        text: 'Hello? Yeah. Got it.',
        duration: 3,
        provider: 'local',
        segmentGranularity: 'utterance',
        segments: [
          { text: 'Hello?', t0: 0, t1: 50 },
          { text: 'Yeah.', t0: 60, t1: 110 },
          { text: 'Got it.', t0: 120, t1: 190 },
        ],
      }),
    });

    await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

    expect(calls.segments).toEqual([
      { noteId: 1, text: 'Hello?', startMs: 0, endMs: 500, speakerLabel: null },
      { noteId: 1, text: 'Yeah.', startMs: 600, endMs: 1100, speakerLabel: null },
      { noteId: 1, text: 'Got it.', startMs: 1200, endMs: 1900, speakerLabel: null },
    ]);
  });

  describe('hallucination filter', () => {
    const utterances = (texts: string[]): TranscriptionResponse => ({
      text: texts.join(' '),
      duration: texts.length,
      provider: 'local',
      segmentGranularity: 'utterance',
      segments: texts.map((text, index) => ({ text, t0: index * 100, t1: index * 100 + 90 })),
    });

    it('drops a known phantom line and keeps the speech', async () => {
      const { deps, calls } = makeDeps({
        transcribe: async () =>
          utterances(['Let us finalize the budget.', 'Thanks for watching!', '[Music]']),
      });

      await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

      expect((calls.segments as Array<{ text: string }>).map((segment) => segment.text)).toEqual([
        'Let us finalize the budget.',
      ]);
    });

    // No audio evidence here says whether a repeat was said or is a decoder loop.
    it('keeps a repeat whole: a lone repeat, a chant, and a line that is mostly one phrase', async () => {
      const spoken = [
        'no no no no no',
        'Defense! Defense! Defense! Defense! Defense! Defense!',
        'and then I told him no no no no no',
        'I said thank you thank you thank you thank you thank you thank you thank you',
        'we want cake we want cake we want cake we want cake we want cake',
      ];
      const { deps, calls } = makeDeps({ transcribe: async () => utterances(spoken) });

      await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

      expect((calls.segments as Array<{ text: string }>).map((segment) => segment.text)).toEqual(
        spoken,
      );
    });

    it('keeps a recording that is only a repeat instead of failing with no speech', async () => {
      const { deps, calls } = makeDeps({
        transcribe: async () => utterances(['no no no no no', 'Thanks for watching!']),
      });

      await processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps);

      expect((calls.segments as Array<{ text: string }>).map((segment) => segment.text)).toEqual([
        'no no no no no',
      ]);
    });

    it('keeps every word of a diarized repeat', async () => {
      const words = ['no', 'no', 'no', 'no', 'no', 'no'];
      const { deps, calls } = makeDeps({
        transcribe: async () => ({
          text: words.join(' '),
          duration: 5,
          provider: 'local',
          segments: words.map((text, index) => ({ text, t0: index * 50, t1: index * 50 + 40 })),
        }),
      });

      await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);

      expect(
        (calls.segments as Array<{ text: string }>).map((segment) => segment.text).join(' '),
      ).toBe('no no no no no no');
    });

    it("drops a short fragment in a script the note's languages do not use", async () => {
      const response = utterances(['We agreed on the launch date.', 'Да.']);
      const withLanguages = makeDeps({ transcribe: async () => response });
      await processMeeting(
        { noteId: 1, wavUri: 'file://m.wav', skipDiarization: true, languages: ['en'] },
        withLanguages.deps,
      );
      expect(
        (withLanguages.calls.segments as Array<{ text: string }>).map((segment) => segment.text),
      ).toEqual(['We agreed on the launch date.']);

      const unknown = makeDeps({ transcribe: async () => response });
      await processMeeting(
        { noteId: 1, wavUri: 'file://m.wav', skipDiarization: true },
        unknown.deps,
      );
      expect(unknown.calls.segments).toHaveLength(2);
    });

    it('filters diarized segments and adds no speaker whose only line was dropped', async () => {
      const { deps, calls } = makeDeps({
        transcribe: async () => ({
          text: 'hello there Thanks for watching!',
          duration: 5,
          provider: 'local',
          segments: [
            { text: 'hello', t0: 0, t1: 60 },
            { text: 'there', t0: 70, t1: 200 },
            { text: 'Thanks', t0: 250, t1: 300 },
            { text: 'for', t0: 300, t1: 350 },
            { text: 'watching!', t0: 350, t1: 420 },
          ],
        }),
      });

      await processMeeting({ noteId: 1, wavUri: 'file://m.wav', expectedSpeakerCount: 2 }, deps);

      expect((calls.segments as Array<{ text: string }>).map((segment) => segment.text)).toEqual([
        'hello there',
      ]);
      expect(
        (calls.speakers as Array<{ speakerLabel: string }>).map((row) => row.speakerLabel),
      ).toEqual(['speaker_0']);
    });

    it('fails with no speech when every segment was a phantom', async () => {
      const { deps, calls } = makeDeps({ transcribe: async () => utterances(['[Music]']) });

      await expect(
        processMeeting({ noteId: 1, wavUri: 'file://m.wav', skipDiarization: true }, deps),
      ).rejects.toThrow('No speech was detected in this recording.');
      expect(calls.segments).toBeUndefined();
      expect(calls.status).toEqual(['transcribing', 'failed']);
    });
  });
});
