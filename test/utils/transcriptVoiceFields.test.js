const test = require("node:test");
const assert = require("node:assert/strict");

const loadState = () => import("../../src/utils/transcriptSpeakerState.ts");
const loadParse = () => import("../../src/utils/parseTranscriptSegments.ts");

test("a saved transcript keeps each line's recording and reviewed mark", async () => {
  const { serializeTranscriptSegments } = await loadState();
  const { parseTranscriptSegments } = await loadParse();
  const serialized = serializeTranscriptSegments([
    {
      id: "a",
      text: "Hello there",
      source: "system",
      timestamp: 4,
      speaker: "speaker_0",
      recordingId: "rec-1",
      speakerReviewed: true,
    },
    { id: "b", text: "Old note line", source: "mic", timestamp: 9 },
  ]);
  const [reviewed, old] = parseTranscriptSegments(serialized);
  assert.equal(reviewed.recordingId, "rec-1");
  assert.equal(reviewed.speakerReviewed, true);
  assert.equal(old.recordingId, undefined);
  assert.equal(old.speakerReviewed, undefined);
  assert.ok(!serialized.includes('"speakerReviewed":false'));
});

test("diarization keeps a reviewed mark and adds the recording", async () => {
  const { mergeTranscriptSegments } = await loadState();
  const [merged] = mergeTranscriptSegments(
    [
      {
        id: "a",
        text: "Hello there",
        source: "system",
        timestamp: 4,
        speakerName: "Tomas",
        speakerLocked: true,
        speakerLockSource: "user",
        speakerReviewed: true,
      },
    ],
    [
      {
        id: "a",
        text: "Hello there",
        source: "system",
        timestamp: 4,
        speaker: "speaker_1",
        recordingId: "rec-2",
      },
    ]
  );
  assert.equal(merged.recordingId, "rec-2");
  assert.equal(merged.speakerReviewed, true);
  assert.equal(merged.speakerName, "Tomas");
});
