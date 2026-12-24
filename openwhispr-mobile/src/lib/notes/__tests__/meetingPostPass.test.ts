const mockTranscribe = jest.fn();
const mockGetInfo = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  cacheDirectory: 'file:///app/cache/',
  getInfoAsync: (...args: unknown[]) => mockGetInfo(...args),
  deleteAsync: jest.fn(async () => undefined),
}));
jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: { transcribe: (...args: unknown[]) => mockTranscribe(...args) },
}));
jest.mock('@/lib/permissions', () => ({
  isNoSpeechError: (error: unknown) => error instanceof Error && /no speech/i.test(error.message),
}));

import {
  BACKFILL_CHUNK_MS,
  BACKFILL_MIN_MS,
  OWED_GAP_MIN_MS,
  backfillDroppedAudio,
  createCloudPostPassDeps,
  mergeTranscript,
  owedWindowsFromSegments,
  recordingDurationMs,
  transcribeRecordingToSegments,
  type PostPassDeps,
} from '../meetingPostPass';
import { EmptyWavRangeError } from '../wavRange';
import type { CloudMeetingSegment } from '../cloudMeetingSegments';
import { assignSpeakersToSegments } from '@/lib/diarization/assignSpeakers';

const RECORDING = 'file:///app/documents/meeting-7.wav';

const makeDeps = (texts: Record<number, string | Error | Error[]> = {}): PostPassDeps => {
  const attempts = new Map<number, number>();
  return {
    extract: jest.fn(
      async (_uri: string, startMs: number) => `file:///app/cache/range-${startMs}.wav`,
    ),
    transcribe: jest.fn(async (uri: string) => {
      const startMs = Number(/range-(\d+)\.wav$/.exec(uri)?.[1]);
      const attempt = attempts.get(startMs) ?? 0;
      attempts.set(startMs, attempt + 1);
      const outcome = texts[startMs];
      if (Array.isArray(outcome)) {
        const next = outcome[attempt];
        if (next instanceof Error) throw next;
        return next ?? `text at ${startMs}`;
      }
      if (outcome instanceof Error) throw outcome;
      return outcome ?? `text at ${startMs}`;
    }),
    cleanup: jest.fn(async () => undefined),
  };
};

const seg = (text: string, startMs: number, sortOrder: number): CloudMeetingSegment => ({
  text,
  startMs,
  endMs: startMs + 1000,
  speakerLabel: null,
  sortOrder,
});

describe('backfillDroppedAudio', () => {
  it('uses two-minute pieces and skips pieces under two seconds', () => {
    expect(BACKFILL_CHUNK_MS).toBe(120_000);
    expect(BACKFILL_MIN_MS).toBe(2000);
  });

  it('transcribes each dropped stretch in pieces of at most two minutes', async () => {
    const deps = makeDeps();
    await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 250_000 }], deps);
    expect((deps.extract as jest.Mock).mock.calls).toEqual([
      [RECORDING, 0, 120_000],
      [RECORDING, 120_000, 240_000],
      [RECORDING, 240_000, 250_000],
    ]);
  });

  it('places backfilled text at the start of its stretch', async () => {
    const deps = makeDeps({ 120_000: '  Second piece.  ' });
    const { segments, failed } = await backfillDroppedAudio(
      RECORDING,
      [{ startMs: 0, endMs: 250_000 }],
      deps,
    );
    expect(failed).toBe(0);
    expect(segments[1]).toEqual({
      text: 'Second piece.',
      startMs: 120_000,
      endMs: 240_000,
      speakerLabel: null,
      sortOrder: 1,
    });
  });

  it('tries a failed stretch once more, then stops and returns it with the rest as failed', async () => {
    const deps = makeDeps({ 120_000: new Error('offline') });
    const { segments, failed, failedWindows } = await backfillDroppedAudio(
      RECORDING,
      [
        { startMs: 0, endMs: 250_000 },
        { startMs: 400_000, endMs: 401_000 },
        { startMs: 500_000, endMs: 510_000 },
      ],
      deps,
    );
    const calls = (deps.transcribe as jest.Mock).mock.calls.map(([uri]) => uri);
    expect(calls.filter((uri) => uri.endsWith('range-120000.wav'))).toHaveLength(2);
    // Offline, every later piece would wait out the same timeouts: none is tried.
    expect(deps.extract).toHaveBeenCalledTimes(2);
    expect(failed).toBe(3);
    expect(failedWindows).toEqual([
      { startMs: 120_000, endMs: 240_000 },
      { startMs: 240_000, endMs: 250_000 },
      { startMs: 500_000, endMs: 510_000 },
    ]);
    expect(segments.map((s) => s.startMs)).toEqual([0]);
  });

  it('does not stop at a stretch the recording cannot give', async () => {
    const deps = makeDeps();
    (deps.extract as jest.Mock).mockRejectedValueOnce(new EmptyWavRangeError());
    const { segments, failed, failedWindows } = await backfillDroppedAudio(
      RECORDING,
      [
        { startMs: 0, endMs: 10_000 },
        { startMs: 20_000, endMs: 30_000 },
      ],
      deps,
    );
    expect(failed).toBe(0);
    expect(failedWindows).toEqual([]);
    expect(segments.map((s) => s.startMs)).toEqual([20_000]);
  });

  it('keeps a stretch whose second try succeeds', async () => {
    const deps = makeDeps({ 0: [new Error('timeout'), 'Got it.'] as unknown as Error[] });
    const { segments, failed } = await backfillDroppedAudio(
      RECORDING,
      [{ startMs: 0, endMs: 10_000 }],
      deps,
    );
    expect(failed).toBe(0);
    expect(segments.map((s) => s.text)).toEqual(['Got it.']);
  });

  it('skips silence', async () => {
    const deps = makeDeps({ 0: '   ', 120_000: '' });
    const { segments, failed } = await backfillDroppedAudio(
      RECORDING,
      [{ startMs: 0, endMs: 240_000 }],
      deps,
    );
    expect(segments).toEqual([]);
    expect(failed).toBe(0);
    // Silence is an answer, not a failure: it is not asked again.
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
  });

  it('skips a stretch the recording does not hold', async () => {
    const deps = makeDeps();
    (deps.extract as jest.Mock).mockImplementation(async (_uri: string, startMs: number) => {
      if (startMs === 0) throw new EmptyWavRangeError();
      return `file:///app/cache/range-${startMs}.wav`;
    });
    const { segments, failed } = await backfillDroppedAudio(
      RECORDING,
      [
        { startMs: 0, endMs: 10_000 },
        { startMs: 20_000, endMs: 30_000 },
      ],
      deps,
    );
    expect(failed).toBe(0);
    expect(segments.map((s) => s.startMs)).toEqual([20_000]);
  });

  it('stops and owes a stretch it could not cut from the recording, with the rest', async () => {
    const deps = makeDeps();
    (deps.extract as jest.Mock).mockImplementation(async (_uri: string, startMs: number) => {
      // A full disk: the stretch is in the recording, but its copy can't be written.
      if (startMs >= 20_000) throw new Error('No space left on device');
      return `file:///app/cache/range-${startMs}.wav`;
    });
    const { segments, failed, failedWindows } = await backfillDroppedAudio(
      RECORDING,
      [
        { startMs: 0, endMs: 10_000 },
        { startMs: 20_000, endMs: 30_000 },
        { startMs: 40_000, endMs: 50_000 },
      ],
      deps,
    );
    expect(segments.map((s) => s.startMs)).toEqual([0]);
    expect(failed).toBe(2);
    expect(failedWindows).toEqual([
      { startMs: 20_000, endMs: 30_000 },
      { startMs: 40_000, endMs: 50_000 },
    ]);
    // The third is not tried: the same disk would refuse it too.
    expect(deps.extract).toHaveBeenCalledTimes(2);
  });

  it('always cleans up the extracted file', async () => {
    const deps = makeDeps({ 120_000: '', 240_000: new Error('offline') });
    await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 250_000 }], deps);
    expect((deps.cleanup as jest.Mock).mock.calls).toEqual([
      ['file:///app/cache/range-0.wav'],
      ['file:///app/cache/range-120000.wav'],
      ['file:///app/cache/range-240000.wav'],
    ]);
  });

  it('finishes the piece in hand and stops before the next once asked to stop', async () => {
    const deps = makeDeps();
    let stop = false;
    (deps.transcribe as jest.Mock).mockImplementation(async (uri: string) => {
      // A meeting starts while the first piece uploads.
      stop = true;
      return `text for ${uri}`;
    });
    const result = await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 250_000 }], deps, {
      shouldStop: () => stop,
    });
    expect(deps.extract).toHaveBeenCalledTimes(1);
    expect(result.segments).toHaveLength(1);
    expect(result.stopped).toBe(true);
    expect(result.failedWindows).toEqual([
      { startMs: 120_000, endMs: 240_000 },
      { startMs: 240_000, endMs: 250_000 },
    ]);
  });

  it('starts nothing when asked to stop before the first piece', async () => {
    const deps = makeDeps();
    const result = await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 10_000 }], deps, {
      shouldStop: () => true,
    });
    expect(deps.extract).not.toHaveBeenCalled();
    expect(result).toEqual({
      segments: [],
      failed: 1,
      failedWindows: [{ startMs: 0, endMs: 10_000 }],
      stopped: true,
    });
  });

  it('never rejects, even when cleanup throws', async () => {
    const deps = makeDeps();
    (deps.cleanup as jest.Mock).mockRejectedValue(new Error('disk'));
    await expect(
      backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 10_000 }], deps),
    ).resolves.toEqual({
      segments: [expect.objectContaining({ text: 'text at 0' })],
      failed: 0,
      failedWindows: [],
    });
  });

  it('does not fall back to raw text when all structured segments are filtered out', async () => {
    const deps = makeDeps();
    deps.transcribeSegments = jest.fn(async () => ({
      text: 'Thank you for watching. [Music] resurrected raw text',
      segments: [
        { text: 'Thank you for watching!', t0: 0, t1: 200 },
        { text: '[Music]', t0: 200, t1: 400 },
      ],
    }));

    const result = await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 10_000 }], deps);
    expect(result).toEqual({
      segments: [],
      failed: 0,
      failedWindows: [],
    });
  });

  it('falls back to raw text only when structured segments are absent', async () => {
    const deps = makeDeps();
    deps.transcribeSegments = jest.fn(async () => ({
      text: 'Kept unstructured text.',
      segments: [],
    }));

    const result = await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 10_000 }], deps);
    expect(result.segments).toEqual([
      {
        text: 'Kept unstructured text.',
        startMs: 0,
        endMs: 10_000,
        speakerLabel: null,
        sortOrder: 0,
      },
    ]);
  });

  it('falls back to raw text when structured segments contain only blank strings (R4-L6)', async () => {
    const deps = makeDeps();
    deps.transcribeSegments = jest.fn(async () => ({
      text: 'Recovered fallback text.',
      segments: [
        { text: '', t0: 0, t1: 100 },
        { text: '   ', t0: 100, t1: 200 },
      ],
    }));

    const result = await backfillDroppedAudio(RECORDING, [{ startMs: 0, endMs: 10_000 }], deps);
    expect(result.segments).toEqual([
      {
        text: 'Recovered fallback text.',
        startMs: 0,
        endMs: 10_000,
        speakerLabel: null,
        sortOrder: 0,
      },
    ]);
  });
});

describe('mergeTranscript', () => {
  it('orders live and backfilled segments by start and renumbers them', () => {
    const live = [seg('a', 0, 0), seg('d', 300_000, 1)];
    const backfilled = [seg('b', 120_000, 0), seg('c', 240_000, 1)];
    const merged = mergeTranscript(live, backfilled);
    expect(merged.map((s) => s.text)).toEqual(['a', 'b', 'c', 'd']);
    expect(merged.map((s) => s.sortOrder)).toEqual([0, 1, 2, 3]);
  });

  it('puts live text first when a backfilled piece starts at the same time', () => {
    const merged = mergeTranscript(
      [seg('live', 5000, 0)],
      [{ ...seg('backfilled', 5000, 0), endMs: 125_000 }],
    );
    expect(merged.map((s) => s.text)).toEqual(['live', 'backfilled']);
  });

  it('skips a backfilled piece already in the note from an earlier resume', () => {
    const earlier = { ...seg('piece', 10_000, 0), endMs: 20_000 };
    const merged = mergeTranscript(
      [seg('live', 0, 0), earlier],
      [{ ...earlier, text: 'piece again' }, seg('new', 30_000, 1)],
    );
    expect(merged.map((s) => s.text)).toEqual(['live', 'piece', 'new']);
  });

  it('skips a piece already merged even once the speaker pass labelled it', () => {
    // Killed during the speaker pass with a list still naming the piece: the next run
    // transcribes it again, and finds it in the note with a speaker by then.
    const piece = { ...seg('Backfilled.', 10_000, 0), endMs: 20_000 };
    const labelled = assignSpeakersToSegments(mergeTranscript([seg('Live.', 0, 0)], [piece]), [
      { speakerLabel: 'SPEAKER_00', startMs: 9000, endMs: 21_000 },
    ]);
    const merged = mergeTranscript(labelled, [{ ...piece, text: 'Backfilled again.' }]);
    expect(merged.map((s) => [s.text, s.speakerLabel])).toEqual([
      ['Live.', null],
      ['Backfilled.', 'SPEAKER_00'],
    ]);
  });

  // The key a merged piece is found by is its window, so the speaker pass must leave it whole.
  it('does not duplicate a long backfilled piece two speakers share after a speaker pass', () => {
    const piece = {
      ...seg('We should ship Friday. Is QA done? Not yet. Then Monday it is.', 10_000, 0),
      endMs: 30_000,
    };
    const turns = [
      { speakerLabel: 'SPEAKER_00', startMs: 10_000, endMs: 20_000 },
      { speakerLabel: 'SPEAKER_01', startMs: 20_000, endMs: 30_000 },
    ];
    const labelled = assignSpeakersToSegments(
      mergeTranscript([seg('Live.', 0, 0)], [piece]),
      turns,
    );
    expect(labelled.map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ['Live.', 0, labelled[0].endMs],
      [piece.text, 10_000, 30_000],
    ]);

    const merged = mergeTranscript(labelled, [{ ...piece }]);
    expect(merged.map((s) => s.text)).toEqual(['Live.', piece.text]);
    // A second speaker pass leaves it as it is.
    expect(assignSpeakersToSegments(merged, turns).map((s) => s.text)).toEqual([
      'Live.',
      piece.text,
    ]);
  });

  it('never alters a live segment', () => {
    const live = [{ ...seg('kept', 1000, 4), endMs: 9000 }];
    const merged = mergeTranscript(live, []);
    expect(merged).toEqual([{ ...live[0], sortOrder: 0 }]);
    expect(live[0].sortOrder).toBe(4);
  });
});

describe('owedWindowsFromSegments', () => {
  const at = (startMs: number, endMs: number): { startMs: number; endMs: number } => ({
    startMs,
    endMs,
  });

  it('owes the head, long gaps and the tail', () => {
    expect(OWED_GAP_MIN_MS).toBe(15_000);
    expect(owedWindowsFromSegments([at(5000, 10_000), at(40_000, 50_000)], 60_000)).toEqual([
      at(0, 5000),
      at(10_000, 40_000),
      at(50_000, 60_000),
    ]);
  });

  it('ignores a gap shorter than 15 seconds', () => {
    expect(owedWindowsFromSegments([at(0, 10_000), at(24_000, 30_000)], 30_000)).toEqual([]);
  });

  it('measures gaps from the furthest end when segments overlap', () => {
    expect(
      owedWindowsFromSegments([at(0, 50_000), at(10_000, 20_000), at(60_000, 70_000)], 70_000),
    ).toEqual([]);
    // Out of order: sorted by start, so the 5-second gap is not owed.
    expect(owedWindowsFromSegments([at(40_000, 60_000), at(0, 20_000)], 60_000)).toEqual([
      at(20_000, 40_000),
    ]);
  });

  it('owes the whole file when nothing was saved', () => {
    expect(owedWindowsFromSegments([], 90_000)).toEqual([at(0, 90_000)]);
  });

  it('drops pieces shorter than the backfill minimum and values it cannot trust', () => {
    expect(
      owedWindowsFromSegments(
        [at(BACKFILL_MIN_MS - 1, 10_000), at(Number.NaN, 5), at(30_000, 20_000)],
        10_000 + BACKFILL_MIN_MS - 1,
      ),
    ).toEqual([]);
    expect(owedWindowsFromSegments([], Number.NaN)).toEqual([]);
  });
});

describe('cloud transcription of a recording', () => {
  beforeEach(() => {
    mockTranscribe.mockReset();
    mockGetInfo.mockReset();
  });

  it('sends a stretch as a meeting recording without cleanup', async () => {
    mockTranscribe.mockResolvedValue({ text: 'Hello', duration: 1, provider: 'cloud' });
    await expect(createCloudPostPassDeps('de').transcribe('file:///app/cache/r.wav')).resolves.toBe(
      'Hello',
    );
    expect(mockTranscribe).toHaveBeenCalledWith({
      audioUri: 'file:///app/cache/r.wav',
      provider: 'cloud',
      purpose: 'meeting',
      requestContext: 'recording',
      fileName: 'meeting.wav',
      mimeType: 'audio/wav',
      language: 'de',
    });
  });

  it('reads no speech as silence', async () => {
    mockTranscribe.mockRejectedValue(new Error('No speech detected'));
    await expect(createCloudPostPassDeps(undefined).transcribe('file:///x.wav')).resolves.toBe('');
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [],
      utteranceTimed: false,
    });
  });

  it('times chunked text on the recording clock', async () => {
    mockTranscribe.mockResolvedValue({
      text: 'one two',
      duration: 0,
      provider: 'cloud',
      segments: [
        { text: ' one ', t0: 0, t1: 12_000 },
        { text: 'two', t0: 24_000, t1: 36_000 },
      ],
    });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [
        { text: 'one', startMs: 0, endMs: 120_000, speakerLabel: null, sortOrder: 0 },
        { text: 'two', startMs: 240_000, endMs: 360_000, speakerLabel: null, sortOrder: 1 },
      ],
      utteranceTimed: false,
    });
  });

  it('reports phrases the server timed as utterance-timed, unless none is left', async () => {
    mockTranscribe.mockResolvedValue({
      text: 'Shall we start? Yes.',
      duration: 0,
      provider: 'cloud',
      segmentGranularity: 'utterance',
      segments: [
        { text: 'Shall we start?', t0: 100, t1: 250 },
        { text: 'Yes.', t0: 300, t1: 340 },
      ],
    });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [
        { text: 'Shall we start?', startMs: 1000, endMs: 2500, speakerLabel: null, sortOrder: 0 },
        { text: 'Yes.', startMs: 3000, endMs: 3400, speakerLabel: null, sortOrder: 1 },
      ],
      utteranceTimed: true,
      measuredSpeech: [
        { startMs: 1000, endMs: 2500 },
        { startMs: 3000, endMs: 3400 },
      ],
    });

    mockTranscribe.mockResolvedValue({
      text: '[Music]',
      duration: 0,
      provider: 'cloud',
      segmentGranularity: 'utterance',
      segments: [{ text: '[Music]', t0: 0, t1: 200 }],
    });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [],
      utteranceTimed: false,
    });
  });

  it('spans a short recording sent whole with one segment', async () => {
    mockTranscribe.mockResolvedValue({ text: ' Short. ', duration: 0, provider: 'cloud' });
    mockGetInfo.mockResolvedValue({ exists: true, size: 44 + 32 * 5000 });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [{ text: 'Short.', startMs: 0, endMs: 5000, speakerLabel: null, sortOrder: 0 }],
      utteranceTimed: false,
    });
  });

  it('drops wrong-script fragments using all spoken languages when multi-language is configured', async () => {
    mockTranscribe.mockResolvedValue({
      text: 'はい Let us ship.',
      duration: 0,
      provider: 'cloud',
      segmentGranularity: 'utterance',
      segments: [
        { text: 'はい', t0: 0, t1: 100 },
        { text: 'Let us ship.', t0: 150, t1: 300 },
      ],
    });
    await expect(
      transcribeRecordingToSegments(RECORDING, undefined, { languages: ['en', 'es'] }),
    ).resolves.toEqual({
      segments: [
        { text: 'Let us ship.', startMs: 1500, endMs: 3000, speakerLabel: null, sortOrder: 0 },
      ],
      utteranceTimed: true,
      measuredSpeech: [{ startMs: 1500, endMs: 3000 }],
    });
  });

  it('reads the length of a recording from its size, and null when it cannot tell', async () => {
    mockGetInfo.mockResolvedValue({ exists: true, size: 44 + 32 * 5000 });
    await expect(recordingDurationMs(RECORDING)).resolves.toBe(5000);
    mockGetInfo.mockResolvedValue({ exists: false });
    await expect(recordingDurationMs(RECORDING)).resolves.toBe(0);
    // Unknown is not empty: a caller must not take it as a recording that owes nothing.
    mockGetInfo.mockRejectedValue(new Error('stat failed'));
    await expect(recordingDurationMs(RECORDING)).resolves.toBeNull();
    mockGetInfo.mockResolvedValue({ exists: true });
    await expect(recordingDurationMs(RECORDING)).resolves.toBeNull();
  });

  it('rejects when the cloud cannot be reached', async () => {
    mockTranscribe.mockRejectedValue(new Error('Network request failed'));
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).rejects.toThrow('Network');
  });

  it('returns no segments when structured segments are all filtered out instead of resurrecting raw text', async () => {
    mockTranscribe.mockResolvedValue({
      text: 'Thank you for watching. [Music] combined fallback',
      duration: 5,
      provider: 'cloud',
      segments: [
        { text: '[Music]', t0: 0, t1: 200 },
        { text: 'Thank you for watching!', t0: 200, t1: 500 },
      ],
    });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [],
      utteranceTimed: false,
    });
  });

  it('falls back to raw text when whole-recording segments contain only blank strings (R4-L6)', async () => {
    mockTranscribe.mockResolvedValue({
      text: 'Whole recording fallback.',
      duration: 5,
      provider: 'cloud',
      segments: [
        { text: '', t0: 0, t1: 100 },
        { text: '  \t ', t0: 100, t1: 200 },
      ],
    });
    mockGetInfo.mockResolvedValue({ exists: true, size: 44 + 32 * 5000 });
    await expect(transcribeRecordingToSegments(RECORDING, undefined)).resolves.toEqual({
      segments: [
        {
          text: 'Whole recording fallback.',
          startMs: 0,
          endMs: 5000,
          speakerLabel: null,
          sortOrder: 0,
        },
      ],
      utteranceTimed: false,
    });
  });
});
