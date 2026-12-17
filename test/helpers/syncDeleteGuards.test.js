const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");

function rowCount(db, table, id) {
  return db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`).get(id).n;
}

test("deleting a note removes it with its chats, speaker names and search words", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote(
    "Board meeting zebracorn",
    "Confidential zebracorn plan",
    "meeting"
  ).note;
  db.setSpeakerMapping(note.id, "speaker_0", null, "Alice");
  db.saveNoteSpeakerEmbeddings(note.id, {
    speaker_0: Buffer.from(new Float32Array([0.1, 0.2]).buffer),
  });
  const firstChat = db.createAgentConversation("First chat", note.id);
  db.addAgentMessage(firstChat.id, "user", "zebracorn?");
  const secondChat = db.createAgentConversation("Second chat", note.id);
  db.addAgentMessage(secondChat.id, "user", "more zebracorn");

  assert.deepEqual(db.deleteNote(note.id), { success: true, id: note.id });

  assert.equal(rowCount(db, "notes", note.id), 0);
  assert.deepEqual(
    db.db.prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?").all("zebracorn"),
    []
  );
  for (const table of ["speaker_mappings", "note_speaker_embeddings"]) {
    const rows = db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE note_id = ?`);
    assert.equal(rows.get(note.id).n, 0);
  }
  for (const chat of [firstChat, secondChat]) {
    assert.equal(rowCount(db, "agent_conversations", chat.id), 0);
    assert.equal(db.getAgentMessages(chat.id).length, 0);
  }
  const again = db.deleteNote(note.id);
  assert.equal(again.success, false);
  assert.equal(again.id, note.id);
});
