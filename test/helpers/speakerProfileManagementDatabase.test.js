const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const { installElectronStub } = require("./harness/electronStub.js");
installElectronStub();
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

const voice = (value) => Buffer.from(new Float32Array(EMBEDDING_DIM).fill(value).buffer);

const valuesOf = (profile) =>
  new Float32Array(
    profile.embedding.buffer,
    profile.embedding.byteOffset,
    profile.embedding.byteLength / 4
  );

// Uses node:sqlite so speaker DB tests still execute locally when better-sqlite3 is built for Electron's ABI.
function createSpeakerDb(t, activeAccountId = "acct-a") {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE spaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'private',
      account_id TEXT,
      workspace_id TEXT
    );
    CREATE TABLE space_accounts (
      space_id INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      PRIMARY KEY (space_id, account_id)
    );
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      account_id TEXT,
      space_id INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE speaker_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      email TEXT,
      embedding BLOB NOT NULL,
      embedding_version INTEGER,
      sample_count INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE speaker_mappings (
      note_id INTEGER NOT NULL,
      speaker_id TEXT NOT NULL,
      profile_id INTEGER,
      display_name TEXT NOT NULL,
      PRIMARY KEY (note_id, speaker_id)
    );
    CREATE TABLE note_speaker_embeddings (
      note_id INTEGER NOT NULL,
      speaker_id TEXT NOT NULL,
      embedding BLOB NOT NULL,
      embedding_version INTEGER,
      PRIMARY KEY (note_id, speaker_id)
    );
  `);
  raw
    .prepare("INSERT INTO spaces (id, kind, account_id) VALUES (1, 'private', ?)")
    .run(activeAccountId);

  let txDepth = 0;
  let spCounter = 0;
  const dbAdapter = {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    transaction:
      (fn) =>
      (...args) => {
        const spName = txDepth > 0 ? `sp_${++spCounter}` : null;
        raw.exec(spName ? `SAVEPOINT ${spName}` : "BEGIN");
        txDepth += 1;
        try {
          const result = fn(...args);
          txDepth -= 1;
          raw.exec(spName ? `RELEASE SAVEPOINT ${spName}` : "COMMIT");
          return result;
        } catch (err) {
          txDepth -= 1;
          raw.exec(spName ? `ROLLBACK TO SAVEPOINT ${spName}` : "ROLLBACK");
          throw err;
        }
      },
    close: () => raw.close(),
  };

  t.after(() => raw.close());

  const mgr = Object.create(DatabaseManager.prototype);
  mgr.db = dbAdapter;
  mgr.activeAccountId = activeAccountId;
  return { mgr, raw };
}

function insertNote(raw, title, { accountId = "acct-a", spaceId = 1 } = {}) {
  return Number(
    raw
      .prepare("INSERT INTO notes (title, account_id, space_id) VALUES (?, ?, ?)")
      .run(title, accountId, spaceId).lastInsertRowid
  );
}

function insertProfile(raw, name, { email = null, samples = 1, value = 1 } = {}) {
  return Number(
    raw
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
      )
      .run(name, email, voice(value), EMBEDDING_VERSION, samples).lastInsertRowid
  );
}

test("deleteSpeakerProfile removes profile and clears speaker_mappings FK without dropping display names", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const noteId = insertNote(raw, "Weekly");
  const profileId = insertProfile(raw, "Sarah", { email: "sarah@example.com", samples: 4 });
  mgr.setSpeakerMapping(noteId, "speaker_0", profileId, "Sarah");

  const res = mgr.deleteSpeakerProfile(profileId);
  assert.deepEqual(res, { success: true, deleted: true });

  assert.equal(mgr.getSpeakerProfiles().length, 0);
  const mappings = mgr.getSpeakerMappings(noteId);
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0].display_name, "Sarah");
  assert.equal(mappings[0].profile_id, null);
});

test("renameSpeakerProfile updates display name, clears email when null, and merges on email collision", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const noteId = insertNote(raw, "Roadmap");
  const sarahId = insertProfile(raw, "Sarah", { email: "sarah@example.com", samples: 3, value: 1 });
  const duplicateId = insertProfile(raw, "Sarah J", { email: null, samples: 1, value: 0 });
  mgr.setSpeakerMapping(noteId, "speaker_0", sarahId, "Sarah");

  const renamedOnly = mgr.renameSpeakerProfile(sarahId, "Sarah Chen");
  assert.equal(renamedOnly.display_name, "Sarah Chen");
  assert.equal(renamedOnly.email, "sarah@example.com");
  assert.equal(mgr.getSpeakerMappings(noteId)[0].display_name, "Sarah Chen");

  const merged = mgr.renameSpeakerProfile(duplicateId, "Sarah Chen (VP)", "SARAH@example.com");
  assert.equal(merged.display_name, "Sarah Chen (VP)");
  assert.equal(merged.email, "sarah@example.com");
  assert.equal(merged.sample_count, 4);
  // Zero-norm duplicate must not dilute the valid profile's unit embedding.
  assert.ok(Math.abs(valuesOf(merged)[0] - 1 / Math.sqrt(EMBEDDING_DIM)) < 1e-6);
  assert.equal(mgr.getSpeakerProfiles().length, 1);
  assert.equal(mgr.getSpeakerMappings(noteId)[0].display_name, "Sarah Chen (VP)");

  const clearedEmail = mgr.renameSpeakerProfile(merged.id, "Sarah Chen", null);
  assert.equal(clearedEmail.email, null);

  assert.throws(() => mgr.renameSpeakerProfile(merged.id, "   "), /Display name is required/);
});
test("mergeSpeakerProfilesById blends embeddings, combines sample counts, and keeps target name", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const noteId = insertNote(raw, "Sync");
  const targetId = insertProfile(raw, "Alex", { samples: 1, value: 1 });
  const sourceId = insertProfile(raw, "Alex M.", {
    email: "alex@example.com",
    samples: 3,
    value: 0,
  });
  mgr.setSpeakerMapping(noteId, "speaker_1", sourceId, "Alex M.");

  const merged = mgr.mergeSpeakerProfilesById(targetId, sourceId);
  assert.equal(merged.display_name, "Alex");
  assert.equal(merged.email, "alex@example.com");
  assert.equal(merged.sample_count, 4);
  // Zero-norm winner falls back to valid loser unit vector without diluting norm.
  assert.ok(Math.abs(valuesOf(merged)[0] - 1 / Math.sqrt(EMBEDDING_DIM)) < 1e-6);
  assert.equal(mgr.getSpeakerProfiles().length, 1);

  const mappings = mgr.getSpeakerMappings(noteId);
  assert.equal(mappings[0].profile_id, merged.id);
  assert.equal(mappings[0].display_name, "Alex");
  assert.throws(
    () => mgr.mergeSpeakerProfilesById(merged.id, merged.id),
    /Cannot merge a speaker profile with itself/
  );
  assert.throws(() => mgr.mergeSpeakerProfilesById(merged.id, 9999), /not found/);
});

test("mergeNoteSpeakers blends L2-normalized note embeddings, avoids double-counting merged profiles, and enforces account scope", (t) => {
  const { mgr, raw } = createSpeakerDb(t, "acct-a");
  const noteId = insertNote(raw, "Design", { accountId: "acct-a" });
  raw.prepare("INSERT INTO spaces (id, kind, account_id) VALUES (2, 'private', 'acct-b')").run();
  const foreignNoteId = insertNote(raw, "Foreign", { accountId: "acct-b", spaceId: 2 });

  const sarahId = insertProfile(raw, "Sarah", { samples: 2, value: 1 });
  const sarahAltId = insertProfile(raw, "S. Chen", { samples: 1, value: 0 });
  mgr.setSpeakerMapping(noteId, "speaker_0", sarahId, "Sarah");
  mgr.setSpeakerMapping(noteId, "speaker_2", sarahAltId, "S. Chen");
  raw
    .prepare(
      "INSERT INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (?, 'speaker_0', ?, 'Sarah Original')"
    )
    .run(foreignNoteId, sarahId);

  mgr.saveNoteSpeakerEmbeddings(noteId, {
    speaker_0: voice(1),
    speaker_2: voice(0),
  });

  // Foreign account note is rejected cleanly.
  assert.deepEqual(mgr.mergeNoteSpeakers(foreignNoteId, "speaker_1", "speaker_0", "Sarah"), {
    success: false,
    error: "Note not found",
  });

  const result = mgr.mergeNoteSpeakers(noteId, "speaker_2", "speaker_0", "Sarah", sarahId);
  assert.equal(result.success, true);
  assert.equal(result.profileId, sarahId);

  // Merging clusters inside one note must NOT silently delete or merge distinct global profiles.
  const profiles = mgr.getSpeakerProfiles();
  assert.equal(profiles.length, 2);
  const sarahProfile = profiles.find((p) => p.id === sarahId);
  assert.equal(sarahProfile.sample_count, 2);

  // Note embedding is L2-normalized.
  const remainingEmbeddings = mgr.getNoteSpeakerEmbeddings(noteId);
  assert.equal(remainingEmbeddings.length, 1);
  assert.equal(remainingEmbeddings[0].speaker_id, "speaker_0");
  const vec = valuesOf(remainingEmbeddings[0]);
  const norm = Math.sqrt(vec.reduce((acc, x) => acc + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5);

  // Foreign account's speaker_mappings display_name was NOT overwritten by acct-a's merge.
  const foreignMapping = raw
    .prepare("SELECT display_name FROM speaker_mappings WHERE note_id = ?")
    .get(foreignNoteId);
  assert.equal(foreignMapping.display_name, "Sarah Original");
});

test("renameSpeakerProfile and mergeSpeakerProfilesById only rewrite display names for the active account", (t) => {
  const { mgr, raw } = createSpeakerDb(t, "acct-a");
  const localNoteId = insertNote(raw, "Local Sync", { accountId: "acct-a", spaceId: 1 });
  raw.prepare("INSERT INTO spaces (id, kind, account_id) VALUES (2, 'private', 'acct-b')").run();
  const foreignNoteId = insertNote(raw, "Foreign Sync", { accountId: "acct-b", spaceId: 2 });

  const targetId = insertProfile(raw, "Sarah", { samples: 2, value: 1 });
  const sourceId = insertProfile(raw, "S. Chen", { samples: 1, value: 0 });
  mgr.setSpeakerMapping(localNoteId, "speaker_0", sourceId, "S. Chen");
  raw
    .prepare(
      "INSERT INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (?, 'speaker_0', ?, 'Foreign Sarah')"
    )
    .run(foreignNoteId, sourceId);

  const merged = mgr.mergeSpeakerProfilesById(targetId, sourceId);
  assert.equal(mgr.getSpeakerMappings(localNoteId)[0].display_name, "Sarah");

  const foreignAfterMerge = raw
    .prepare("SELECT profile_id, display_name FROM speaker_mappings WHERE note_id = ?")
    .get(foreignNoteId);
  assert.equal(foreignAfterMerge.profile_id, null);
  assert.equal(foreignAfterMerge.display_name, "Foreign Sarah");

  mgr.renameSpeakerProfile(merged.id, "Sarah Updated");
  assert.equal(mgr.getSpeakerMappings(localNoteId)[0].display_name, "Sarah Updated");

  const foreignAfterRename = raw
    .prepare("SELECT display_name FROM speaker_mappings WHERE note_id = ?")
    .get(foreignNoteId);
  assert.equal(foreignAfterRename.display_name, "Foreign Sarah");
});

test("upsertSpeakerProfile does not collide two same-named people with distinct emails and rename updates locked note transcripts", (t) => {
  const { mgr, raw } = createSpeakerDb(t, "acct-a");
  raw.exec("ALTER TABLE notes ADD COLUMN transcript TEXT");

  const alexA = mgr.upsertSpeakerProfile("Alex", "alex@alpha.com", voice(1));
  const alexB = mgr.upsertSpeakerProfile("Alex", "alex@beta.com", voice(0.5));
  assert.notEqual(alexA.id, alexB.id);
  assert.equal(mgr.getSpeakerProfiles().length, 2);

  const noteId = insertNote(raw, "Sync", { accountId: "acct-a", spaceId: 1 });
  raw.prepare("UPDATE notes SET transcript = ? WHERE id = ?").run(
    JSON.stringify([
      { id: "1", source: "system", speaker: "speaker_0", speakerName: "Alex", text: "Hi" },
      { id: "2", source: "system", speaker: "speaker_0", speakerName: "Guest", text: "Override" },
    ]),
    noteId
  );
  mgr.setSpeakerMapping(noteId, "speaker_0", alexA.id, "Alex");

  mgr.renameSpeakerProfile(alexA.id, "Alex Alpha");
  assert.deepEqual(mgr._lastUpdatedProfileNoteIds, [noteId]);
  const updatedTranscript = JSON.parse(
    raw.prepare("SELECT transcript FROM notes WHERE id = ?").get(noteId).transcript
  );
  assert.equal(updatedTranscript[0].speakerName, "Alex Alpha");
  assert.equal(updatedTranscript[1].speakerName, "Guest");
});

test("profile rename marks modified notes sync_status='pending' and skips soft-deleted notes", (t) => {
  const { raw, mgr } = createSpeakerDb(t);
  raw.exec("ALTER TABLE notes ADD COLUMN transcript TEXT");
  raw.exec("ALTER TABLE notes ADD COLUMN sync_status TEXT DEFAULT 'synced'");
  raw.exec("ALTER TABLE notes ADD COLUMN deleted_at TEXT");

  const profile = mgr.upsertSpeakerProfile("Dana", "dana@acme.com", voice(1));
  const activeId = insertNote(raw, "Active", { accountId: "acct-a", spaceId: 1 });
  const deletedId = insertNote(raw, "Deleted", { accountId: "acct-a", spaceId: 1 });

  const transcriptJson = JSON.stringify([
    { id: "1", source: "system", speaker: "speaker_0", speakerName: "Dana", text: "Hello" },
  ]);
  raw
    .prepare("UPDATE notes SET transcript = ?, sync_status = 'synced' WHERE id = ?")
    .run(transcriptJson, activeId);
  raw
    .prepare(
      "UPDATE notes SET transcript = ?, sync_status = 'synced', deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?"
    )
    .run(transcriptJson, deletedId);

  mgr.setSpeakerMapping(activeId, "speaker_0", profile.id, "Dana");
  mgr.setSpeakerMapping(deletedId, "speaker_0", profile.id, "Dana");

  mgr.renameSpeakerProfile(profile.id, "Dana Smith");
  assert.deepEqual(mgr._lastUpdatedProfileNoteIds, [activeId]);

  const activeRow = raw
    .prepare("SELECT transcript, sync_status FROM notes WHERE id = ?")
    .get(activeId);
  assert.equal(JSON.parse(activeRow.transcript)[0].speakerName, "Dana Smith");
  assert.equal(activeRow.sync_status, "pending");

  const deletedRow = raw
    .prepare("SELECT transcript, sync_status FROM notes WHERE id = ?")
    .get(deletedId);
  assert.equal(JSON.parse(deletedRow.transcript)[0].speakerName, "Dana");
  assert.equal(deletedRow.sync_status, "synced");
});

const customVoice = (values) => Buffer.from(new Float32Array(values).buffer);
const vecNorm = (arr) => Math.sqrt(arr.reduce((sum, v) => sum + v * v, 0));

test("mergeSpeakerProfilesById unit-normalizes blended embeddings and survives antipodal cancellation", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const idA = Number(
    raw
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Alice", null, customVoice([3, 0, 0, 0]), EMBEDDING_VERSION, 3).lastInsertRowid
  );
  const idB = Number(
    raw
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Alice B", "alice@example.com", customVoice([0, 4, 0, 0]), EMBEDDING_VERSION, 1)
      .lastInsertRowid
  );

  const merged = mgr.mergeSpeakerProfilesById(idA, idB);
  const vec = valuesOf(merged);
  assert.ok(Math.abs(vecNorm(vec) - 1) < 1e-5, "merged embedding must be unit norm");
  // 3:1 weighted blend of [1,0,0,0] and [0,1,0,0] -> normalized [3/sqrt(10), 1/sqrt(10), 0, 0]
  assert.ok(Math.abs(vec[0] - 3 / Math.sqrt(10)) < 1e-5);
  assert.ok(Math.abs(vec[1] - 1 / Math.sqrt(10)) < 1e-5);

  // Antipodal merge with equal sample counts keeps winner's unit vector instead of zeroing out.
  const idC = Number(
    raw
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Antipodal", null, customVoice([-vec[0], -vec[1], 0, 0]), EMBEDDING_VERSION, 4)
      .lastInsertRowid
  );
  const afterAntipodal = mgr.mergeSpeakerProfilesById(merged.id, idC);
  const antiVec = valuesOf(afterAntipodal);
  assert.ok(Math.abs(vecNorm(antiVec) - 1) < 1e-5);
  assert.ok(Math.abs(antiVec[0] - vec[0]) < 1e-5);
});

test("_findSpeakerProfile avoids guessing among multiple distinct-email profiles with the same name", (t) => {
  const { mgr } = createSpeakerDb(t);
  const alexA = mgr.upsertSpeakerProfile("Alex", "alex@alpha.com", customVoice([1, 0, 0, 0]));
  assert.equal(mgr._findSpeakerProfile("Alex", null, null)?.id, alexA.id);

  const alexB = mgr.upsertSpeakerProfile("Alex", "alex@beta.com", customVoice([0, 1, 0, 0]));
  assert.notEqual(alexA.id, alexB.id);
  // Ambiguous email-less lookup must return null rather than guessing.
  assert.equal(mgr._findSpeakerProfile("Alex", null, null), null);

  // An email-less profile with the same name is returned unambiguously.
  const alexNoEmail = mgr.upsertSpeakerProfile("Alex", null, customVoice([0, 0, 1, 0]));
  assert.equal(alexNoEmail.email, null);
  assert.equal(mgr._findSpeakerProfile("Alex", null, null)?.id, alexNoEmail.id);
});

test("mergeNoteSpeakers normalizes before 50/50 blend and preserves target embedding on unmapped merge", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const noteId = insertNote(raw, "Unmapped Merge");
  // Target has norm 10 along X, source has norm 1 along Y; normalized 50/50 blend must be equal weight [0.707, 0.707, 0, 0].
  mgr.saveNoteSpeakerEmbeddings(noteId, {
    speaker_0: customVoice([10, 0, 0, 0]),
    speaker_1: customVoice([0, 1, 0, 0]),
  });

  const res = mgr.mergeNoteSpeakers(noteId, "speaker_1", "speaker_0", "Jordan", null);
  assert.equal(res.success, true);
  assert.ok(res.profileId);

  const profile = mgr.getSpeakerProfiles(true).find((p) => p.id === res.profileId);
  const vec = valuesOf(profile);
  const expected = 1 / Math.sqrt(2);
  assert.ok(Math.abs(vecNorm(vec) - 1) < 1e-5);
  assert.ok(Math.abs(vec[0] - expected) < 1e-5, `target voice must be preserved, got ${vec[0]}`);
  assert.ok(
    Math.abs(vec[1] - expected) < 1e-5,
    `source voice must be blended equally, got ${vec[1]}`
  );
});

test("_updateProfileMappingNames uses pre-update mapping names, cleans unnamed segments, drains takeLastUpdatedProfileNoteIds, and does not leak rolled-back IDs", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  raw.exec("ALTER TABLE notes ADD COLUMN transcript TEXT");
  raw.exec("ALTER TABLE notes ADD COLUMN deleted_at TEXT");
  raw.exec("ALTER TABLE notes ADD COLUMN sync_status TEXT DEFAULT 'synced'");
  raw.exec("ALTER TABLE notes ADD COLUMN updated_at DATETIME");

  const profile = mgr.upsertSpeakerProfile("Alice", "alice@acme.com", customVoice([1, 0, 0, 0]));
  const noteId = insertNote(raw, "Weekly");
  const badJsonNoteId = insertNote(raw, "Corrupt Transcript");

  // Mapping had prior nickname "Ali" distinct from profile.display_name "Alice".
  mgr.setSpeakerMapping(noteId, "speaker_0", profile.id, "Ali");
  mgr.setSpeakerMapping(badJsonNoteId, "speaker_0", profile.id, "Ali");

  raw.prepare("UPDATE notes SET transcript = ? WHERE id = ?").run(
    JSON.stringify([
      {
        id: "1",
        source: "system",
        speaker: "speaker_0",
        speakerName: "Ali",
        text: "prior mapping name",
      },
      {
        id: "2",
        source: "system",
        speaker: "speaker_0",
        speakerIsPlaceholder: true,
        suggestedName: "Someone",
        suggestedProfileId: 99,
        speakerStatus: "suggested",
        text: "unnamed placeholder segment",
      },
      { id: "3", source: "system", speaker: "speaker_0", speakerName: "Override", text: "keep" },
    ]),
    noteId
  );
  raw.prepare("UPDATE notes SET transcript = ? WHERE id = ?").run("{invalid json", badJsonNoteId);

  mgr.renameSpeakerProfile(profile.id, "Alice Smith");
  assert.deepEqual(mgr.takeLastUpdatedProfileNoteIds(), [noteId]);
  assert.deepEqual(mgr.takeLastUpdatedProfileNoteIds(), []);

  const segs = JSON.parse(
    raw.prepare("SELECT transcript FROM notes WHERE id = ?").get(noteId).transcript
  );
  assert.equal(segs[0].speakerName, "Alice Smith");
  assert.equal(segs[1].speakerName, "Alice Smith");
  assert.equal(segs[1].speakerIsPlaceholder, false);
  assert.equal("suggestedName" in segs[1], false);
  assert.equal("suggestedProfileId" in segs[1], false);
  assert.equal(segs[1].speakerStatus, "confirmed");
  assert.equal(segs[2].speakerName, "Override");

  // If a rename transaction throws and rolls back, no rolled-back note IDs leak into _lastUpdatedProfileNoteIds.
  const failingNoteId = insertNote(raw, "Rollback Test");
  mgr.setSpeakerMapping(failingNoteId, "speaker_0", profile.id, "Alice Smith");
  raw
    .prepare("UPDATE notes SET transcript = ? WHERE id = ?")
    .run(
      JSON.stringify([
        { id: "1", source: "system", speaker: "speaker_0", speakerName: "Alice Smith", text: "Hi" },
      ]),
      failingNoteId
    );
  const origUpdate = mgr._updateProfileMappingNames.bind(mgr);
  mgr._updateProfileMappingNames = (...args) => {
    origUpdate(...args);
    throw new Error("simulated failure after transcript update");
  };
  assert.throws(() => mgr.renameSpeakerProfile(profile.id, "Alice Rollback"), /simulated failure/);
  assert.deepEqual(mgr.takeLastUpdatedProfileNoteIds(), []);
  // Transaction rolled back cleanly: profile display_name is still "Alice Smith".
  assert.equal(
    raw.prepare("SELECT display_name FROM speaker_profiles WHERE id = ?").get(profile.id)
      .display_name,
    "Alice Smith"
  );
});

test("upsertSpeakerProfile rolls back update atomically if email-collision merge throws", (t) => {
  const { mgr, raw } = createSpeakerDb(t);
  const existing = mgr.upsertSpeakerProfile("Alice", null, customVoice([1, 0, 0, 0]));
  mgr.upsertSpeakerProfile("Alice Work", "alice@acme.com", customVoice([0, 1, 0, 0]));

  mgr._mergeSpeakerProfilesInTx = () => {
    throw new Error("simulated merge failure");
  };

  assert.throws(
    () =>
      mgr.upsertSpeakerProfile(
        "Alice Updated",
        "alice@acme.com",
        customVoice([0.9, 0.4, 0, 0]),
        existing.id
      ),
    /simulated merge failure/
  );

  // Update prior to the failing merge must have been rolled back.
  const after = raw
    .prepare("SELECT display_name, email, sample_count FROM speaker_profiles WHERE id = ?")
    .get(existing.id);
  assert.equal(after.display_name, "Alice");
  assert.equal(after.email, null);
  assert.equal(after.sample_count, 1);
});
