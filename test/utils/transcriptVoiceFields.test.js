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

test("only a name the owner gave a line counts as the owner's label", async () => {
  const { labelledByOwner } = await import("../../src/utils/voiceLines.ts");
  const base = { id: "a", text: "Hello", source: "system", timestamp: 4, speaker: "speaker_0" };
  assert.equal(
    labelledByOwner({
      ...base,
      speakerName: "Ada",
      speakerLocked: true,
      speakerLockSource: "user",
    }),
    true
  );
  assert.equal(labelledByOwner({ ...base, speakerName: "Ada", speakerLocked: true }), true);
  assert.equal(
    labelledByOwner({
      ...base,
      speakerName: "Ada",
      speakerLocked: true,
      speakerLockSource: "diarization",
    }),
    false
  );
  assert.equal(labelledByOwner({ ...base, speakerName: "Ada" }), false);
  assert.equal(labelledByOwner({ ...base, suggestedName: "Ada", suggestedProfileId: 3 }), false);
});
