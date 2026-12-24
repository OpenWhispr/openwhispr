const test = require("node:test");
const assert = require("node:assert/strict");
const {
  BYTES_PER_SECOND,
  createRollingPreviewBuffer,
} = require("../../src/helpers/rollingPreviewBuffer");

function makePcm(durationMs, amplitude) {
  const sampleCount = Math.round((durationMs / 1000) * (BYTES_PER_SECOND / 2));
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return buf;
}

const vadSilence = (frames = 2) => ({
  mode: "silero-vad",
  hasSpeech: false,
  speechFrames: 0,
  totalFrames: frames,
  trailingNonSpeechFrames: frames,
});

const vadSpeech = (speechFrames = 2, totalFrames = 2, trailingNonSpeechFrames = 0) => ({
  mode: "silero-vad",
  hasSpeech: speechFrames >= 2,
  speechFrames,
  totalFrames,
  trailingNonSpeechFrames,
});

test("keeps pre-roll before speech onset, ignores isolated 1-frame spikes, and confirms onset across consecutive packets", () => {
  const buffer = createRollingPreviewBuffer({ preRollMs: 200, pauseCommitMs: 600 });

  // Quiet ambient pre-roll + isolated single-frame spike -> must NOT trigger.
  buffer.pushPcm(makePcm(150, 80), vadSilence(5));
  buffer.pushPcm(makePcm(50, 200), vadSpeech(1, 2, 0));
  buffer.pushPcm(makePcm(50, 80), vadSilence(2));
  assert.equal(buffer.takeDecodeSnapshot(), null);

  // Real speech spans two consecutive 50 ms packets (1 frame + 1 frame = 2 frames).
  buffer.pushPcm(makePcm(50, 5000), vadSpeech(1, 1, 0));
  assert.equal(buffer.takeDecodeSnapshot(), null, "waits for second onset frame");

  buffer.pushPcm(makePcm(50, 5000), vadSpeech(1, 2, 0));
  const snap = buffer.takeDecodeSnapshot();
  assert.ok(snap, "second speech frame confirms onset");
  assert.equal(snap.shouldCommit, false);
  // Snapshot includes pre-roll ahead of the confirmed onset packets.
  assert.ok(snap.pcm.length > makePcm(100, 0).length);
});

test("accumulates speech across ticks without slicing words and commits on natural pause without redundant re-decode", () => {
  const buffer = createRollingPreviewBuffer({
    preRollMs: 200,
    pauseCommitMs: 600,
    trailingSilenceCapMs: 200,
  });

  buffer.pushPcm(makePcm(200, 0), vadSilence(6));
  assert.equal(buffer.takeDecodeSnapshot(), null);

  // Tick 1: speech starts.
  buffer.pushPcm(makePcm(400, 6000), vadSpeech(12, 12, 0));
  const snap1 = buffer.takeDecodeSnapshot();
  assert.ok(snap1);
  assert.equal(snap1.shouldCommit, false);
  assert.deepEqual(buffer.applyDecodeResult(snap1, "Hey can you"), {
    fullText: "Hey can you",
    committedSegment: "",
    activeText: "Hey can you",
    committed: false,
    changed: true,
  });

  // Tick 2: utterance grows in place, no mid-word cut.
  buffer.pushPcm(makePcm(400, 6000), vadSpeech(12, 12, 0));
  buffer.pushPcm(makePcm(200, 0), vadSilence(6));
  const snap2 = buffer.takeDecodeSnapshot();
  assert.ok(snap2);
  assert.equal(snap2.shouldCommit, false);
  assert.ok(snap2.pcm.length > snap1.pcm.length);
  assert.deepEqual(buffer.applyDecodeResult(snap2, "Hey can you send that to Mark."), {
    fullText: "Hey can you send that to Mark.",
    committedSegment: "",
    activeText: "Hey can you send that to Mark.",
    committed: false,
    changed: true,
  });

  // Pause reaches 600 ms with no new speech since snap2 -> fast-path commits with 0 ASR calls!
  assert.deepEqual(buffer.pushPcm(makePcm(450, 0), vadSilence(14)), { pauseTriggered: true });
  const settled = buffer.commitSettledIfReady();
  assert.deepEqual(settled, {
    fullText: "Hey can you send that to Mark.",
    committedSegment: "Hey can you send that to Mark.",
    activeText: "",
    committed: true,
    changed: false,
    reusedActive: true,
  });
  assert.equal(buffer.takeDecodeSnapshot(), null);

  // Next utterance appends cleanly with joinTranscriptSegments.
  buffer.pushPcm(makePcm(400, 6000), vadSpeech(12, 12, 0));
  const snap3 = buffer.takeDecodeSnapshot();
  assert.ok(snap3);
  assert.deepEqual(buffer.applyDecodeResult(snap3, "Actually make that Sarah."), {
    fullText: "Hey can you send that to Mark. Actually make that Sarah.",
    committedSegment: "",
    activeText: "Actually make that Sarah.",
    committed: false,
    changed: true,
  });
});

test("runs final commit decode when speech arrived after last decode and preserves audio arriving mid-decode", () => {
  const buffer = createRollingPreviewBuffer({ pauseCommitMs: 500 });

  buffer.pushPcm(makePcm(400, 6000), vadSpeech(12, 12, 0));
  buffer.pushPcm(makePcm(550, 0), vadSilence(17));
  // Never decoded yet -> commitSettledIfReady must not skip the commit decode.
  assert.equal(buffer.commitSettledIfReady(), null);

  const commitSnap = buffer.takeDecodeSnapshot();
  assert.ok(commitSnap?.shouldCommit);

  // New speech arrives while the async commit decode is in flight.
  const nextWordPcm = makePcm(300, 7000);
  buffer.pushPcm(nextWordPcm, vadSpeech(9, 9, 0));

  buffer.applyDecodeResult(commitSnap, "First sentence.");

  const nextSnap = buffer.takeDecodeSnapshot();
  assert.ok(nextSnap);
  assert.equal(nextSnap.shouldCommit, false);
  assert.equal(nextSnap.pcm.length, nextWordPcm.length);
  assert.equal(
    buffer.applyDecodeResult(nextSnap, "Second sentence").fullText,
    "First sentence. Second sentence"
  );
});

test("commits continuous speech at the quietest energy valley on maxUtteranceMs and carries the tail forward", () => {
  const buffer = createRollingPreviewBuffer({
    pauseCommitMs: 650,
    maxUtteranceMs: 1200,
    valleySearchMs: 600,
    valleyWindowMs: 100,
  });

  // 800 ms loud, 160 ms quiet valley, 400 ms loud -> total 1360 ms >= 1200 ms.
  buffer.pushPcm(makePcm(800, 8000), vadSpeech(25, 25, 0));
  buffer.pushPcm(makePcm(160, 200), vadSpeech(5, 5, 0));
  buffer.pushPcm(makePcm(400, 8000), vadSpeech(12, 12, 0));

  const snap = buffer.takeDecodeSnapshot();
  assert.ok(snap?.shouldCommit);
  const fullBytes = Math.round(1.36 * BYTES_PER_SECOND);
  assert.ok(snap.pcm.length < fullBytes, "valley cut should sit before the hard limit");
  assert.ok(
    snap.pcm.length >= Math.round(0.78 * BYTES_PER_SECOND) &&
      snap.pcm.length <= Math.round(1.0 * BYTES_PER_SECOND),
    `valley cut (${snap.pcm.length} bytes) should land inside the quiet dip`
  );

  const committed = buffer.applyDecodeResult(snap, "First half");
  assert.equal(committed.committed, true);
  assert.equal(committed.fullText, "First half");

  // Post-valley speech remained buffered for the next utterance.
  const tailSnap = buffer.takeDecodeSnapshot();
  assert.ok(tailSnap);
  assert.equal(tailSnap.pcm.length, fullBytes - snap.pcm.length);
});

test("joins CJK committed and active utterances without inserting stray spaces", () => {
  const buffer = createRollingPreviewBuffer({ pauseCommitMs: 500 });
  buffer.pushPcm(makePcm(300, 6000), { mode: "acoustic", hasSpeech: true });
  buffer.pushPcm(makePcm(550, 0), { mode: "acoustic", hasSpeech: false });
  const snap1 = buffer.takeDecodeSnapshot();
  buffer.applyDecodeResult(snap1, "今天天气");

  buffer.pushPcm(makePcm(300, 6000), { mode: "acoustic", hasSpeech: true });
  const snap2 = buffer.takeDecodeSnapshot();
  assert.equal(buffer.applyDecodeResult(snap2, "很好").fullText, "今天天气很好");
});
