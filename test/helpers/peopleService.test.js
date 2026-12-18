const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { installElectronStub } = require("./harness/electronStub.js");
installElectronStub();
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");
const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");
const { MeetingRecordings } = require("../../src/helpers/meetingRecordings.js");
const { VoiceClipService } = require("../../src/helpers/voiceClips.js");
const { PeopleService } = require("../../src/helpers/peopleService.js");
const { createSpeakerSqlite } = require("./harness/sqliteAdapter.js");

const ffmpegAvailable = (() => {
  try {
    return fs.existsSync(getFFmpegPath());
  } catch {
    return false;
  }
})();
const skip = ffmpegAvailable ? false : "ffmpeg-static binary not installed in node_modules";

const T0 = 1_765_900_000_000;
const RATE = 24000;

function tonePcm(parts) {
  const total = parts.reduce((sum, part) => sum + part.seconds, 0);
  const buffer = Buffer.alloc(total * RATE * 2);
  let offset = 0;
  for (const { seconds, frequency } of parts) {
    for (let i = 0; i < seconds * RATE; i++) {
      const value = frequency
        ? Math.round(9000 * Math.sin((2 * Math.PI * frequency * i) / RATE))
        : 0;
      buffer.writeInt16LE(value, (offset + i) * 2);
    }
    offset += seconds * RATE;
  }
  return buffer;
}

const vectorFor = (rate) => {
  const vector = new Float32Array(EMBEDDING_DIM);
  vector[0] = rate * 20;
  vector[1] = 1 - rate * 20;
  vector[2] = 0.1;
  return vector;
};

const stubEmbedder = {
  async extractEmbeddingFromSamples(samples, { minSeconds = 1.5 } = {}) {
    if (samples.length < 16000 * minSeconds) return null;
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1] < 0 !== samples[i] < 0) crossings += 1;
    }
    return vectorFor(crossings / samples.length);
  },
};

const LOW = vectorFor((2 * 220) / 16000);
const HIGH = vectorFor((2 * 660) / 16000);
const toBuffer = (vector) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-people-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { raw, db } = createSpeakerSqlite(t);
  const database = Object.create(DatabaseManager.prototype);
  database.db = db;
  database.getNote = (id) => raw.prepare("SELECT * FROM notes WHERE id = ?").get(id) ?? null;
  database.updateNote = (id, updates) => {
    raw.prepare("UPDATE notes SET transcript = ? WHERE id = ?").run(updates.transcript, id);
    return { success: true, note: database.getNote(id) };
  };
  void database.voice;
  const tomasId = Number(
    raw
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version) VALUES ('Tomas', 'tomas@example.com', ?, ?)"
      )
      .run(toBuffer(LOW), EMBEDDING_VERSION).lastInsertRowid
  );
  const recordings = new MeetingRecordings({
    rootDir: path.join(root, "recordings"),
    ffmpegPath: getFFmpegPath,
    now: () => T0,
  });
  const pcmPath = path.join(root, "system.pcm");
  fs.writeFileSync(
    pcmPath,
    tonePcm([
      { seconds: 4, frequency: 220 },
      { seconds: 4, frequency: 660 },
      { seconds: 2, frequency: 0 },
      { seconds: 4, frequency: 220 },
      { seconds: 4, frequency: 660 },
    ])
  );
  const recordingId = recordings.stage({
    noteId: 1,
    tracks: [{ source: "system", pcmPath, startedAt: T0 }],
  });
  const line = (timestamp, end, speaker, text, extra = {}) => ({
    source: "system",
    timestamp,
    endTimestamp: end,
    speaker,
    text,
    recordingId,
    ...extra,
  });
  const transcript = [
    line(0.2, 3.8, "speaker_0", "Yes I posted the link in the chat"),
    line(4.2, 7.8, "speaker_1", "Thanks, I will read it after lunch"),
    line(10.2, 13.8, "speaker_0", "Then we can decide on Friday"),
    line(14.2, 17.8, "speaker_1", "Friday works for me as well"),
  ];
  raw
    .prepare(
      "INSERT INTO notes (id, title, transcript, participants, created_at) VALUES (1, 'Weekly', ?, ?, '2026-12-10 09:00:00')"
    )
    .run(
      JSON.stringify(transcript),
      JSON.stringify([
        { email: "tomas@example.com", displayName: "Tomas" },
        { email: "kim@example.com", displayName: "Kim" },
      ])
    );
  raw
    .prepare(
      "INSERT INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (1, 'speaker_0', ?, 'Tomas')"
    )
    .run(tomasId);
  raw
    .prepare(
      "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding, embedding_version) VALUES (1, 'speaker_0', ?, ?), (1, 'speaker_1', ?, ?)"
    )
    .run(toBuffer(LOW), EMBEDDING_VERSION, toBuffer(HIGH), EMBEDDING_VERSION);
  recordings.setTimeline(recordingId, { startMs: T0 });
  await recordings.finalize(recordingId);
  const voiceClips = new VoiceClipService({
    database,
    recordings,
    embedder: stubEmbedder,
    clipsDir: path.join(root, "clips"),
  });
  const changed = [];
  let recordingNote = null;
  const service = new PeopleService({
    database,
    recordings,
    voiceClips,
    isNoteRecording: (noteId) => noteId === recordingNote,
    onNoteChanged: (noteId) => changed.push(noteId),
  });
  const transcriptOf = () => JSON.parse(database.getNote(1).transcript);
  return {
    raw,
    database,
    service,
    voiceClips,
    tomasId,
    changed,
    transcriptOf,
    setRecording: (id) => {
      recordingNote = id;
    },
  };
}

test("an existing person and the meeting's invitees are listed", { skip }, async (t) => {
  const { service, tomasId } = await setup(t);
  const people = service.list();
  assert.deepEqual(
    people.map((person) => person.name),
    ["You", "Kim", "Tomas"]
  );
  const tomas = people.find((person) => person.profileId === tomasId);
  assert.equal(tomas.state, "learning");
  assert.equal(tomas.clipCount, 0);
  assert.equal(tomas.suggestionCount, 2);
  const kim = people.find((person) => person.name === "Kim");
  assert.equal(kim.state, "none");
  assert.equal(kim.suggestionCount, 1);
});

test(
  "It's Tomas fixes the line, makes a clip and counts as a right review",
  { skip },
  async (t) => {
    const { service, tomasId, transcriptOf, changed, database } = await setup(t);
    const person = service.get(`p:${tomasId}`);
    const suggestion = person.suggestions.find((entry) => entry.line.timestamp === 0.2);
    const result = await service.answer({ key: person.key, suggestion, answer: "yes" });
    assert.equal(result.success, true);
    assert.equal(result.clipIds.length, 1);
    const [first] = transcriptOf();
    assert.equal(first.speakerName, "Tomas");
    assert.equal(first.speakerReviewed, true);
    assert.equal(first.speakerLockSource, "user");
    assert.deepEqual(changed, [1]);
    const after = service.get(`p:${tomasId}`);
    assert.equal(after.clipCount, 1);
    assert.equal(after.clips[0].noteTitle, "Weekly");
    assert.equal(after.review.right, 1);
    assert.equal(after.review.wrong, 0);
    assert.ok(!after.suggestions.some((entry) => entry.line.timestamp === 0.2));
    const audio = service.readClip(after.clips[0].id);
    assert.equal(audio.mimeType, "audio/ogg");
    assert.ok(audio.data.length > 0);
    assert.equal(database.voice.allReviews().length, 1);
  }
);

test("Not Tomas is remembered and counts as a wrong review", { skip }, async (t) => {
  const { service, tomasId } = await setup(t);
  const person = service.get(`p:${tomasId}`);
  const suggestion = person.suggestions.find((entry) => entry.line.timestamp === 10.2);
  await service.answer({ key: person.key, suggestion, answer: "not" });
  const after = service.get(`p:${tomasId}`);
  assert.ok(!after.suggestions.some((entry) => entry.line.timestamp === 10.2));
  assert.equal(after.review.wrong, 1);
  assert.equal(after.clipCount, 0);
});

test(
  "confirming an invitee's speaker names it and gives them their first clips",
  { skip },
  async (t) => {
    const { service, transcriptOf, raw } = await setup(t);
    const kim = service.list().find((person) => person.name === "Kim");
    const [suggestion] = service.get(kim.key).suggestions;
    assert.equal(suggestion.kind, "speaker");
    assert.equal(suggestion.lineCount, 2);
    const result = await service.answer({ key: kim.key, suggestion, answer: "yes" });
    assert.equal(result.clipIds.length, 2);
    const mapping = raw
      .prepare("SELECT * FROM speaker_mappings WHERE note_id = 1 AND speaker_id = 'speaker_1'")
      .get();
    assert.equal(mapping.display_name, "Kim");
    assert.equal(mapping.profile_id, result.profileId);
    const profile = raw
      .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
      .get(result.profileId);
    assert.equal(profile.email, "kim@example.com");
    assert.ok(
      transcriptOf()
        .filter((segment) => segment.speaker === "speaker_1")
        .every((segment) => segment.speakerName === "Kim" && segment.speakerLocked)
    );
    const listed = service.list().find((person) => person.name === "Kim");
    assert.equal(listed.key, `p:${result.profileId}`);
    assert.equal(listed.state, "learning");
    assert.equal(listed.suggestionCount, 0);
  }
);

test(
  "a line the user gave someone else stays theirs and never becomes the speaker's clip",
  { skip },
  async (t) => {
    const { service, transcriptOf, raw, voiceClips } = await setup(t);
    const transcript = transcriptOf().map((segment) =>
      segment.timestamp === 14.2
        ? { ...segment, speakerName: "Alice", speakerLocked: true, speakerLockSource: "user" }
        : segment
    );
    raw.prepare("UPDATE notes SET transcript = ? WHERE id = 1").run(JSON.stringify(transcript));
    const kim = service.list().find((person) => person.name === "Kim");
    const [suggestion] = service.get(kim.key).suggestions;
    assert.equal(suggestion.lineCount, 1);
    const result = await service.answer({ key: kim.key, suggestion, answer: "yes" });
    assert.deepEqual(
      voiceClips.voice.listClips(result.profileId).map((clip) => clip.start_ms - T0),
      [4200]
    );
    const alice = transcriptOf().find((segment) => segment.timestamp === 14.2);
    assert.equal(alice.speakerName, "Alice");
  }
);

test("Someone else moves the line to that person", { skip }, async (t) => {
  const { service, tomasId, transcriptOf } = await setup(t);
  const person = service.get(`p:${tomasId}`);
  const suggestion = person.suggestions.find((entry) => entry.line.timestamp === 10.2);
  const result = await service.answer({
    key: person.key,
    suggestion,
    answer: { name: "Olle", email: "olle@example.com" },
  });
  assert.equal(result.clipIds.length, 1);
  assert.equal(transcriptOf()[2].speakerName, "Olle");
  const after = service.get(`p:${tomasId}`);
  assert.equal(after.review.wrong, 1);
  const olle = service.list().find((entry) => entry.name === "Olle");
  assert.equal(olle.clipCount, 1);
});

test("a note that is still recording can't be changed from People", { skip }, async (t) => {
  const { service, tomasId, setRecording } = await setup(t);
  const person = service.get(`p:${tomasId}`);
  setRecording(1);
  await assert.rejects(
    service.answer({ key: person.key, suggestion: person.suggestions[0], answer: "yes" }),
    { code: "recording" }
  );
});

test("a line plays from the kept recording", { skip }, async (t) => {
  const { service, transcriptOf } = await setup(t);
  const [first, second] = transcriptOf();
  const audio = await service.lineAudio(1, { ...first, end: first.endTimestamp }, second);
  assert.equal(audio.mimeType, "audio/wav");
  assert.ok(audio.durationMs > 3500 && audio.durationMs < 4200);
  assert.ok(audio.data.length > 44);
  assert.equal(await service.lineAudio(2, first), null);
});

test("deleting a person removes their clips and unlinks their meetings", { skip }, async (t) => {
  const { service, tomasId, raw, voiceClips } = await setup(t);
  const person = service.get(`p:${tomasId}`);
  await service.answer({ key: person.key, suggestion: person.suggestions[0], answer: "yes" });
  const [clip] = service.get(`p:${tomasId}`).clips;
  const file = voiceClips.voice.getClip(clip.id).file_path;
  assert.ok(fs.existsSync(file));
  assert.equal(service.deletePerson(person.key).success, true);
  assert.ok(!fs.existsSync(file));
  assert.equal(
    raw.prepare("SELECT profile_id FROM speaker_mappings WHERE speaker_id = 'speaker_0'").get()
      .profile_id,
    null
  );
  assert.ok(!service.list().some((entry) => entry.profileId === tomasId));
});

test("the recording info says when the recording is deleted", { skip }, async (t) => {
  const { service } = await setup(t);
  const info = service.recordingInfo(1);
  assert.equal(info.retentionDays, 30);
  assert.equal(info.recordings.length, 1);
  assert.equal(info.recordings[0].expiresAt, T0 + 30 * 24 * 60 * 60 * 1000);
});

test(
  "a line the app called Tomas and the user renamed counts against Tomas",
  { skip },
  async (t) => {
    const { service, tomasId, transcriptOf } = await setup(t);
    const [first] = transcriptOf();
    service.recordReview({
      noteId: 1,
      line: first,
      appProfileId: null,
      appLabel: "Tomas",
      answer: { name: "Kim", email: "kim@example.com" },
    });
    const tomas = service.get(`p:${tomasId}`);
    assert.equal(tomas.review.wrong, 1);
    assert.equal(tomas.review.right, 0);
  }
);
