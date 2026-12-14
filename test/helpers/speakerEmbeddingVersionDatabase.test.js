const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

// The embedding model before the zh-en CAM++ wrote 512 values.
const LEGACY_DIM = 512;
const voice = (dim, value) => Buffer.from(new Float32Array(dim).fill(value).buffer);
// A driver may hand back a Buffer that is a view into a larger read, so decode
// the same alignment-safe way the app does (see bufferToFloat32).
const valuesOf = (profile) =>
  require("../../src/helpers/speakerEmbeddings.js").bufferToFloat32(profile.embedding);

// A profile as an earlier build stored it, or one in the current version.
function insertProfile(
  db,
  name,
  { email = null, version = null, samples = 1, value = 1, embedding = null } = {}
) {
  const dim = version === EMBEDDING_VERSION ? EMBEDDING_DIM : LEGACY_DIM;
  return db.db
    .prepare(
      "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
    )
    .run(name, email, embedding ?? voice(dim, value), version, samples).lastInsertRowid;
}

const profileRow = (db, id) => db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(id);

test("a database from an earlier build gains the version column, its rows left stale", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Meeting", "", "meeting").note;
  db.db.exec("ALTER TABLE speaker_profiles DROP COLUMN embedding_version");
  db.db.exec("ALTER TABLE note_speaker_embeddings DROP COLUMN embedding_version");
  db.db
    .prepare("INSERT INTO speaker_profiles (display_name, embedding) VALUES (?, ?)")
    .run("Alice", voice(LEGACY_DIM, 1));
  db.db
    .prepare(
      "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)"
    )
    .run(note.id, "speaker_0", voice(LEGACY_DIM, 1));
  db.db.close();

  const upgraded = new DatabaseManager();
  t.after(() => upgraded.db.close());

  assert.equal(profileRow(upgraded, 1).embedding_version, null);
  assert.deepEqual(upgraded.getSpeakerProfiles(true), []);
  assert.deepEqual(
    upgraded.getSpeakerProfiles().map((profile) => profile.display_name),
    ["Alice"]
  );
  assert.deepEqual(upgraded.getNoteSpeakerEmbeddings(note.id), []);
});

test("only current-version voices are returned for matching", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Meeting", "", "meeting").note;
  insertProfile(db, "Stale");
  insertProfile(db, "Current", { version: EMBEDDING_VERSION });
  db.db
    .prepare(
      "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)"
    )
    .run(note.id, "speaker_0", voice(LEGACY_DIM, 1));
  db.saveNoteSpeakerEmbeddings(note.id, { speaker_1: voice(EMBEDDING_DIM, 1) });

  assert.deepEqual(
    db.getSpeakerProfiles(true).map((profile) => profile.display_name),
    ["Current"]
  );
  assert.equal(db.getSpeakerProfiles().length, 2);
  assert.deepEqual(
    db.getNoteSpeakerEmbeddings(note.id).map((row) => [row.speaker_id, row.embedding_version]),
    [["speaker_1", EMBEDDING_VERSION]]
  );
});

test("labeling a stale profile replaces its voice in place, then blends as before", (t) => {
  const db = createDb(t);
  if (!db) return;
  const id = insertProfile(db, "Alice", { email: "alice@example.com", samples: 12 });

  const enrolled = db.upsertSpeakerProfile("Alice", null, voice(EMBEDDING_DIM, 1));
  assert.equal(enrolled.id, id);
  assert.equal(enrolled.email, "alice@example.com");
  assert.equal(enrolled.embedding_version, EMBEDDING_VERSION);
  assert.equal(enrolled.sample_count, 1);
  const expectedUnit = 1 / Math.sqrt(EMBEDDING_DIM);
  assert.ok(
    valuesOf(enrolled).every((v) => Math.abs(v - expectedUnit) < 1e-5),
    "re-enrolled stale profile embedding must be unit-normalized"
  );

  // Zero-norm samples are rejected without poisoning or incrementing sample_count.
  const rejectedZero = db.upsertSpeakerProfile("Alice", null, voice(EMBEDDING_DIM, 0));
  assert.equal(rejectedZero.sample_count, 1);

  const secondSample = Buffer.from(
    new Float32Array(EMBEDDING_DIM).map((_, i) => (i < EMBEDDING_DIM / 2 ? 1 : 0.5)).buffer
  );
  const blended = db.upsertSpeakerProfile("Alice", null, secondSample);
  assert.equal(blended.sample_count, 2);
  assert.equal(valuesOf(blended).length, EMBEDDING_DIM);
  // L2-normalized centroid has unit norm.
  const norm = Math.sqrt(valuesOf(blended).reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5, `expected unit norm, got ${norm}`);
});

// Embeddings became unit length without a new version, so older profiles hold much longer
// vectors in the same space.
test("a voice stored before embeddings were unit length still takes its share of a new sample", (t) => {
  const db = createDb(t);
  if (!db) return;
  insertProfile(db, "Alice", { version: EMBEDDING_VERSION, value: 8 });

  // Unit length and at a right angle to the stored voice.
  const sample = new Float32Array(EMBEDDING_DIM).map(
    (_, index) => (index < EMBEDDING_DIM / 2 ? 1 : -1) / Math.sqrt(EMBEDDING_DIM)
  );
  const blended = valuesOf(db.upsertSpeakerProfile("Alice", null, Buffer.from(sample.buffer)));

  // With sample_count=1 -> alpha=0.5, pre-blend unit normalization gives equal weight
  // to the legacy norm-8 stored voice and the unit-length incoming sample (cancellation on 2nd half).
  assert.ok(blended[0] > 0);
  assert.ok(Math.abs(blended.at(-1)) < 1e-5);
});

// attachEmailToProfile merges the two profiles when the email belongs to another.
test("merging profiles keeps the current voice and never blends across versions", (t) => {
  const db = createDb(t);
  if (!db) return;

  const staleWinner = insertProfile(db, "Stale", { email: "a@example.com", samples: 10 });
  const currentLoser = insertProfile(db, "Current", { version: EMBEDDING_VERSION, samples: 2 });
  let merged = db.attachEmailToProfile(currentLoser, "a@example.com");
  assert.equal(merged.id, staleWinner);
  assert.equal(merged.embedding_version, EMBEDDING_VERSION);
  assert.equal(merged.sample_count, 2);
  assert.equal(valuesOf(merged).length, EMBEDDING_DIM);

  const stale = insertProfile(db, "Old", { email: "b@example.com", samples: 4 });
  const alsoStale = insertProfile(db, "Older", { samples: 6 });
  merged = db.attachEmailToProfile(alsoStale, "b@example.com");
  assert.equal(merged.id, alsoStale);
  assert.equal(merged.embedding_version, null);
  assert.equal(profileRow(db, stale), undefined);

  const axis0 = new Float32Array(EMBEDDING_DIM);
  axis0[0] = 1;
  const axis1 = new Float32Array(EMBEDDING_DIM);
  axis1[1] = 1;
  const first = insertProfile(db, "First", {
    email: "c@example.com",
    version: EMBEDDING_VERSION,
    samples: 1,
    embedding: Buffer.from(axis0.buffer),
  });
  const second = insertProfile(db, "Second", {
    version: EMBEDDING_VERSION,
    samples: 3,
    embedding: Buffer.from(axis1.buffer),
  });
  merged = db.attachEmailToProfile(second, "c@example.com");
  assert.equal(merged.sample_count, 4);
  const mergedVec = valuesOf(merged);
  const mergedNorm = Math.sqrt(mergedVec.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(mergedNorm - 1) < 1e-5, `expected unit norm, got ${mergedNorm}`);
  // Weighted 1:3 blend of axis0 and axis1, then L2-normalized -> [1/sqrt(10), 3/sqrt(10), 0, ...].
  assert.ok(Math.abs(mergedVec[0] - 1 / Math.sqrt(10)) < 1e-5);
  assert.ok(Math.abs(mergedVec[1] - 3 / Math.sqrt(10)) < 1e-5);
  assert.equal(profileRow(db, first), undefined);
});

// A note recorded before the current embeddings has no voice to enroll.
test("a label without a voice links the person's profile and never creates one", (t) => {
  const db = createDb(t);
  if (!db) return;
  const alice = insertProfile(db, "Alice", { email: "alice@example.com" });
  const bob = insertProfile(db, "Bob");

  assert.equal(db.linkSpeakerProfile("Someone", null, alice).id, alice);
  assert.equal(db.linkSpeakerProfile("Ali", "Alice@Example.com").id, alice);
  assert.equal(db.linkSpeakerProfile("Bob", null).id, bob);
  assert.equal(db.linkSpeakerProfile("Carol", "carol@example.com"), null);
  assert.equal(db.getSpeakerProfiles().length, 2);

  const withEmail = db.linkSpeakerProfile("Bob", "bob@example.com");
  assert.equal(withEmail.id, bob);
  assert.equal(withEmail.email, "bob@example.com");
  assert.equal(profileRow(db, alice).display_name, "Alice");
});
