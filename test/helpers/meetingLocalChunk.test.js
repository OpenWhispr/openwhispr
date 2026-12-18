const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MAX_BACKLOG_CHUNK_MS,
  OVERLAP_PREFIX_MS,
  bufferDurationMs,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
  segmentsToSentenceTimings,
} = require("../../src/helpers/meetingLocalChunk");
const fx = require("./harness/pcmFixtures");

const T = 1_700_000_000_000;
const FRAME_SAMPLES = fx.SAMPLE_RATE / 10;

const silence = (durationMs) =>
  fx.toInt16Buffer(new Float32Array((durationMs / 1000) * fx.SAMPLE_RATE));
const tone = (durationMs) => fx.toInt16Buffer(fx.makeSine({ durationMs }));

const tone100ms = tone(100);
const tone1s = tone(1000);
const silence2s = silence(2000);
const silenceToneSilence = Buffer.concat([silence(2000), tone(1000), silence(2000)]);

function entriesFrom(buffer, startAt) {
  return fx
    .chunkBuffer(buffer, FRAME_SAMPLES)
    .map((slice, index) => ({ buffer: slice, startAt: startAt + index * 100 }));
}

test("bufferDurationMs reads PCM16 mono length at the sample rate", () => {
  assert.equal(bufferDurationMs(tone100ms), 100);
  assert.equal(bufferDurationMs(tone1s), 1000);
});

test("a capture time is used as the buffer's start", () => {
  assert.equal(localBufferEntry(tone100ms, { capturedAt: T }).startAt, T);
});

test("with no capture time the start is the receipt time minus the buffer's length", () => {
  assert.equal(localBufferEntry(tone100ms, { receivedAt: T }).startAt, T - 100);
  assert.equal(localBufferEntry(tone100ms, { now: () => T }).startAt, T - 100);
});

test("speech bounds are the first and last audible frames", () => {
  const chunk = describeLocalChunk(entriesFrom(silenceToneSilence, T));
  assert.equal(chunk.startAt, T);
  assert.equal(chunk.endAt, T + 5000);
  assert.equal(chunk.speechStartAt, T + 2000);
  assert.equal(chunk.speechEndAt, T + 3000);
  assert.equal(chunk.pcm.length, silenceToneSilence.length);
});

test("a hole in the chunk doesn't pull later speech earlier", () => {
  const entries = [...entriesFrom(tone1s, T), ...entriesFrom(tone1s, T + 4000)];
  const chunk = describeLocalChunk(entries);
  assert.equal(chunk.endAt, T + 5000);
  assert.equal(chunk.speechEndAt, T + 5000);
});

test("a chunk with nothing audible uses the chunk's own bounds", () => {
  const chunk = describeLocalChunk(entriesFrom(silence2s, T));
  assert.deepEqual([chunk.speechStartAt, chunk.speechEndAt], [T, T + 2000]);
  assert.equal(chunk.audibleRms, null);
});

test("audibleRms measures speech frames without dilution from surrounding silence", () => {
  const onlySpeech = describeLocalChunk(entriesFrom(tone1s, T));
  const padded = describeLocalChunk(entriesFrom(silenceToneSilence, T));
  assert.ok(onlySpeech.audibleRms > 0.02);
  assert.ok(Math.abs(padded.audibleRms - onlySpeech.audibleRms) < 1e-4);
});

test("an empty chunk is null", () => assert.equal(describeLocalChunk([]), null));

test("takeReadyLocalChunk cuts cleanly in a natural pause >= 240 ms without carrying overlap", () => {
  // 3.4s speech + 300ms pause + 1.0s next phrase => cuts inside the 300ms pause with zero overlap
  const buf = Buffer.concat([tone(3400), silence(300), tone(1000)]);
  const entries = entriesFrom(buf, T);
  const belowMin = takeReadyLocalChunk(entriesFrom(tone(2500), T));
  assert.equal(belowMin, null, "holds when buffered fresh audio is below minFreshMs");

  const ready = takeReadyLocalChunk(entries);
  assert.ok(ready);
  assert.equal(ready.chunk.overlapMs, 0);
  assert.ok(ready.chunk.endAt >= T + 3450 && ready.chunk.endAt <= T + 3650);
  assert.equal(
    ready.remainingEntries.some((e) => e.isOverlapPrefix),
    false,
    "clean pause cut carries no overlap prefix"
  );
});

test("takeReadyLocalChunk cuts at the quietest energy valley on continuous multi-speaker speech and carries an overlap prefix", () => {
  // Continuous audible audio (5.8s) with a quieter dip around 4.5-4.6s (still audible, simulating cross-talk)
  const loudA = fx.toInt16Buffer(fx.makeSine({ durationMs: 4500, amplitude: 0.4 }));
  const dip = fx.toInt16Buffer(fx.makeSine({ durationMs: 120, amplitude: 0.04 }));
  const loudB = fx.toInt16Buffer(fx.makeSine({ durationMs: 1200, amplitude: 0.4 }));
  const entries = entriesFrom(Buffer.concat([loudA, dip, loudB]), T);

  const first = takeReadyLocalChunk(entries);
  assert.ok(first);
  assert.ok(
    first.chunk.endAt >= T + 4500 && first.chunk.endAt <= T + 4750,
    `expected cut near valley (~4.6s), got ${first.chunk.endAt - T}ms`
  );
  assert.equal(first.remainingEntries[0]?.isOverlapPrefix, true);
  assert.equal(bufferDurationMs(first.remainingEntries[0].buffer), 480);

  // If silence follows the overlap prefix and Stop flushes, the stale overlap prefix is dropped.
  const silentTail = [
    ...first.remainingEntries.slice(0, 1),
    ...entriesFrom(silence(1500), T + 4620),
  ];
  const flushedSilent = takeReadyLocalChunk(silentTail, { force: true });
  assert.equal(flushedSilent.chunk.audibleRms, null);
  assert.equal(flushedSilent.chunk.overlapMs, 0);
});

test("deduplicateChunkSeam strips overlapped boundary words and sub-chunk timings only when overlapMs > 0", () => {
  // No overlap: deliberate word repetition across a natural pause is preserved.
  const noOverlap = deduplicateChunkSeam("No.", "No, I disagree.", { overlapMs: 0 });
  assert.equal(noOverlap.text, "No, I disagree.");

  // Multi-word punctuation-insensitive seam deduplication with overlapMs > 0.
  const multiWord = deduplicateChunkSeam(
    "Would you be just ballpark footprint? It's sort of like a low",
    "like a low millions if the team gets their druthers.",
    { overlapMs: 480 }
  );
  assert.equal(multiWord.text, "millions if the team gets their druthers.");

  // Sentence timings strictly inside overlapMs are pruned cleanly.
  const timed = deduplicateChunkSeam(
    "First sentence ends here.",
    "ends here. Second sentence starts cleanly.",
    {
      overlapMs: 480,
      sentenceTimings: [
        { text: "ends here.", startOffsetMs: 0, endOffsetMs: 400 },
        { text: "Second sentence starts cleanly.", startOffsetMs: 440, endOffsetMs: 2800 },
      ],
    }
  );
  assert.equal(timed.text, "Second sentence starts cleanly.");
  assert.equal(timed.sentenceTimings.length, 1);
  assert.equal(timed.sentenceTimings[0].text, "Second sentence starts cleanly.");

  // Empty previousText (e.g. after a silent/skipped chunk) preserves short <440ms opening spans,
  // and CJK spans join without inserting ASCII spaces.
  const afterSkip = deduplicateChunkSeam("", "好的。我們開始吧。", {
    overlapMs: 480,
    sentenceTimings: [
      { text: "好的。", startOffsetMs: 40, endOffsetMs: 360 },
      { text: "我們開始吧。", startOffsetMs: 420, endOffsetMs: 1800 },
    ],
  });
  assert.equal(afterSkip.text, "好的。我們開始吧。");
  assert.equal(afterSkip.sentenceTimings.length, 2);

  // A short remark clipped by the previous chunk's end (absent from previousText) is kept.
  const recovered = deduplicateChunkSeam("Let's ship Monday.", "Yes. Sounds great.", {
    overlapMs: 480,
    sentenceTimings: [
      { text: "Yes.", startOffsetMs: 80, endOffsetMs: 380 },
      { text: "Sounds great.", startOffsetMs: 450, endOffsetMs: 1600 },
    ],
  });
  assert.equal(recovered.text, "Yes. Sounds great.");
  assert.equal(recovered.sentenceTimings.length, 2);
});

test("bufferEntriesDurationMs measures only fresh audio and excludes leading overlap", () => {
  const overlap = { buffer: tone(480), startAt: T, isOverlapPrefix: true };
  const fresh = entriesFrom(tone(5000), T + 480);
  assert.equal(bufferEntriesDurationMs([]), 0);
  assert.equal(bufferEntriesDurationMs([overlap]), 0);
  assert.equal(bufferEntriesDurationMs([overlap, ...fresh]), 5000);
});

test("a backlog chunk and its overlap fit one 30s Whisper window", () => {
  assert.ok(MAX_BACKLOG_CHUNK_MS + OVERLAP_PREFIX_MS <= 30_000);
});

test("takeReadyLocalChunk caps a 60s pause-rich backlog to <= MAX_BACKLOG_CHUNK_MS per slice", () => {
  // 12 utterances of 4.6s speech + 400ms silence = 60s total.
  const parts = [];
  for (let i = 0; i < 12; i += 1) {
    parts.push(tone(4600), silence(400));
  }
  let entries = entriesFrom(Buffer.concat(parts), T);
  const chunks = [];
  while (entries.length > 0) {
    const taken = takeReadyLocalChunk(entries);
    if (!taken) break;
    chunks.push(taken.chunk);
    entries = taken.remainingEntries;
  }
  assert.ok(chunks.length >= 3, `expected >= 3 bounded chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    const durMs = bufferDurationMs(chunk.pcm);
    assert.ok(
      durMs <= MAX_BACKLOG_CHUNK_MS,
      `pause-cut backlog chunk exceeded cap: ${durMs}ms > ${MAX_BACKLOG_CHUNK_MS}ms`
    );
    assert.equal(chunk.overlapMs, 0);
  }
  assert.ok(chunks[0].startAt === T);
  assert.ok(chunks[1].startAt >= T + 19_000 && chunks[1].startAt <= T + MAX_BACKLOG_CHUNK_MS);
  assert.ok(bufferEntriesDurationMs(entries) < 3200);
});

test("takeReadyLocalChunk caps 60s of continuous speech at valley boundaries with overlap", () => {
  let entries = entriesFrom(tone(60_000), T);
  const chunks = [];
  while (entries.length > 0) {
    const taken = takeReadyLocalChunk(entries);
    if (!taken) break;
    chunks.push(taken.chunk);
    entries = taken.remainingEntries;
  }
  assert.ok(chunks.length >= 3, `expected >= 3 chunks for 60s speech, got ${chunks.length}`);
  for (const chunk of chunks) {
    const durMs = bufferDurationMs(chunk.pcm);
    assert.ok(
      durMs <= MAX_BACKLOG_CHUNK_MS + OVERLAP_PREFIX_MS,
      `continuous-speech chunk exceeded cap + overlap: ${durMs}ms`
    );
  }
  assert.equal(chunks[0].startAt, T);
  assert.equal(chunks[0].overlapMs, 0);
  assert.equal(chunks[1].overlapMs, OVERLAP_PREFIX_MS);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].contentStartAt, chunks[i - 1].endAt);
  }
});

test("takeReadyLocalChunk drains leading silence from a large backlog without dropping trailing speech", () => {
  let entries = entriesFrom(Buffer.concat([silence(30_000), tone(20_000)]), T);
  const chunks = [];
  while (entries.length > 0) {
    const taken = takeReadyLocalChunk(entries, {
      force: chunks.length > 0 && bufferEntriesDurationMs(entries) < 3200,
    });
    if (!taken) break;
    chunks.push(taken.chunk);
    entries = taken.remainingEntries;
  }
  assert.equal(bufferDurationMs(chunks[0].pcm), MAX_BACKLOG_CHUNK_MS);
  assert.equal(chunks[0].audibleRms, null);
  assert.equal(chunks[0].startAt, T);
  assert.equal(chunks.at(-1).endAt, T + 50_000);
  const audibleChunks = chunks.filter((c) => c.audibleRms !== null);
  assert.ok(audibleChunks.length >= 1);
  assert.equal(audibleChunks[0].speechStartAt, T + 30_000);
  assert.equal(audibleChunks.at(-1).speechEndAt, T + 50_000);
});

test("takeReadyLocalChunk drops stale overlap when a pause cut after a valley at the cap lands in pure silence", () => {
  // Speech followed by silence straddling the cap (only 60ms silent before it).
  const entries = entriesFrom(
    Buffer.concat([tone(MAX_BACKLOG_CHUNK_MS - 60), silence(5_000), tone(10_000)]),
    T
  );
  const first = takeReadyLocalChunk(entries);
  assert.ok(first);
  assert.equal(first.remainingEntries[0]?.isOverlapPrefix, true);

  // Next cut lands in the leading silent stretch and must drop the stale speech overlap.
  const second = takeReadyLocalChunk(first.remainingEntries);
  assert.ok(second);
  assert.equal(second.chunk.overlapMs, 0);
  assert.equal(second.chunk.audibleRms, null);
  assert.equal(
    second.chunk.pcm.every((byte) => byte === 0),
    true,
    "silent pause-cut chunk must not carry stale overlap speech"
  );
});

test("takeReadyLocalChunk never bridges overlap across a capture gap (> 50ms)", () => {
  const loudA = fx.toInt16Buffer(
    fx.makeSine({ durationMs: MAX_BACKLOG_CHUNK_MS - 100, amplitude: 0.4 })
  );
  const quieter = fx.toInt16Buffer(fx.makeSine({ durationMs: 100, amplitude: 0.08 }));
  const entryA = localBufferEntry(Buffer.concat([loudA, quieter]), { capturedAt: T });
  const entryB = localBufferEntry(tone(10_000), { capturedAt: T + 60_000 });

  const first = takeReadyLocalChunk([entryA, entryB]);
  assert.ok(first);
  assert.equal(
    first.remainingEntries.some((e) => e.isOverlapPrefix),
    false,
    "valley cut right before a capture gap must not attach an overlap prefix"
  );

  // Also guard against a pre-existing overlap entry followed by a later capture gap.
  const staleOverlap = { buffer: tone(480), startAt: T, isOverlapPrefix: true };
  const afterGap = entriesFrom(tone(6000), T + 10_000);
  const resumed = takeReadyLocalChunk([staleOverlap, ...afterGap]);
  assert.ok(resumed);
  assert.equal(resumed.chunk.overlapMs, 0);
  assert.equal(resumed.chunk.startAt, T + 10_000);

  const forcedAfterGap = takeReadyLocalChunk(
    [staleOverlap, ...entriesFrom(tone(2000), T + 10_000)],
    { force: true }
  );
  assert.ok(forcedAfterGap);
  assert.equal(forcedAfterGap.chunk.overlapMs, 0);
  assert.equal(forcedAfterGap.chunk.startAt, T + 10_000);
});

test("takeReadyLocalChunk force: true drops stale overlap on oversized pure silence", () => {
  const staleOverlap = { buffer: tone(480), startAt: T, isOverlapPrefix: true };
  let entries = [staleOverlap, ...entriesFrom(silence(30_000), T + 480)];
  const chunks = [];
  while (entries.length > 0) {
    const taken = takeReadyLocalChunk(entries, { force: true });
    assert.ok(taken);
    chunks.push(taken.chunk);
    entries = taken.remainingEntries;
  }
  assert.equal(chunks.length, 2);
  assert.equal(bufferDurationMs(chunks[0].pcm), MAX_BACKLOG_CHUNK_MS);
  assert.equal(bufferDurationMs(chunks[1].pcm), 30_000 - MAX_BACKLOG_CHUNK_MS);
  for (const chunk of chunks) {
    assert.equal(chunk.overlapMs, 0);
    assert.equal(chunk.audibleRms, null);
  }
});

test("takeReadyLocalChunk force: true still bounds oversized backlogs and splits single large entries", () => {
  // Single 60s Buffer entry simulates a coalesced backlog flushed on stop.
  let entries = [localBufferEntry(tone(60_000), { capturedAt: T })];
  const chunks = [];
  let consumedBytes = 0;
  while (entries.length > 0) {
    const taken = takeReadyLocalChunk(entries, { force: true });
    assert.ok(taken);
    chunks.push(taken.chunk);
    consumedBytes += taken.consumedEntries.reduce((sum, e) => sum + e.buffer.length, 0);
    entries = taken.remainingEntries;
  }
  assert.ok(chunks.length >= 3, `expected >= 3 bounded stop chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(
      bufferDurationMs(chunk.pcm) <= MAX_BACKLOG_CHUNK_MS + OVERLAP_PREFIX_MS,
      `stop chunk exceeded cap: ${bufferDurationMs(chunk.pcm)}ms`
    );
  }
  assert.equal(chunks[0].startAt, T);
  assert.equal(chunks.at(-1).endAt, T + 60_000);
  assert.equal(consumedBytes, 60_000 * 48);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].contentStartAt, chunks[i - 1].endAt);
  }
});

test("whisper segments become sentence timings the seam dedup can prune", () => {
  assert.equal(segmentsToSentenceTimings(undefined), undefined);
  assert.equal(segmentsToSentenceTimings([{ start: 0, end: 1, text: "  " }]), undefined);

  const timings = segmentsToSentenceTimings([
    { start: 0, end: 0.4, text: "ends here." },
    { start: 0.44, end: 2.8, text: " Second sentence starts cleanly. " },
    { start: Number.NaN, end: 3, text: "dropped" },
  ]);
  assert.deepEqual(timings, [
    { text: "ends here.", startOffsetMs: 0, endOffsetMs: 400 },
    { text: "Second sentence starts cleanly.", startOffsetMs: 440, endOffsetMs: 2800 },
  ]);

  const deduped = deduplicateChunkSeam(
    "First sentence ends here.",
    "ends here. Second sentence starts cleanly.",
    { overlapMs: 480, sentenceTimings: timings }
  );
  assert.equal(deduped.text, "Second sentence starts cleanly.");
  assert.deepEqual(deduped.sentenceTimings, [timings[1]]);
});
