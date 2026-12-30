const test = require("node:test");
const assert = require("node:assert/strict");
const { saveLiveTranscriptCheckpoint } = require("../../src/helpers/liveTranscriptCheckpoint");

function fixture() {
  const note = { id: 1, transcript: null };
  const writes = [];
  const db = {
    activeAccountId: "a",
    getNote: (id) => (id === note.id ? note : null),
    updateNote: (_id, patch) => {
      Object.assign(note, patch);
      writes.push(note.transcript);
      return { success: true, note };
    },
  };
  const save = (rows, base) =>
    saveLiveTranscriptCheckpoint(db, 1, {
      accountId: "a",
      append: !!base,
      segments: JSON.stringify(rows),
      base,
    });
  return { db, note, writes, save };
}

test("every acknowledged append leaves a standalone transcript, including after corrections", () => {
  const { note, writes, save } = fixture();
  const first = { text: "one ]", speaker: "Me" };
  const second = { text: "two 🦜" };
  const ack = save([first]);
  const next = save([second], ack.revision);
  assert.notEqual(next.revision, ack.revision);
  assert.deepEqual(JSON.parse(note.transcript), [first, second]);
  assert.equal(save([first, second]).revision, next.revision);
  assert.equal(writes.length, 2);
  first.speaker = "Jo";
  save([first, second]);
  assert.deepEqual(JSON.parse(note.transcript), [first, second]);
  assert.equal(writes.length, 3);
});

test("a stale checkpoint cannot append to a changed, deleted or cross-account note", () => {
  const { db, note, writes, save } = fixture();
  const ack = save([{ text: "one" }]);
  note.transcript = '[{"text":"changed elsewhere"}]';
  const delta = () => save([{ text: "two" }], ack.revision);
  assert.equal(delta().code, "STALE_CHECKPOINT");
  note.deleted_at = "now";
  assert.equal(delta().code, "NOTE_GONE");
  db.activeAccountId = "b";
  db.getNote = () => assert.fail("reading a different account");
  assert.equal(delta().code, "AUTH_CONTEXT_CHANGED");
  assert.equal(writes.length, 1);
});
