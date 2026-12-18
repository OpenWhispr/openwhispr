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
const {
  VoiceClipService,
  selectCleanLines,
  clipWindow,
} = require("../../src/helpers/voiceClips.js");
const { createSpeakerSqlite } = require("./harness/sqliteAdapter.js");
const { toFloat32 } = require("../../src/helpers/voiceMatcher.js");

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

const stubEmbedder = {
  calls: 0,
  async extractEmbeddingFromSamples(samples, { minSeconds = 1.5 } = {}) {
    this.calls += 1;
    if (samples.length < 16000 * minSeconds) return null;
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1] < 0 !== samples[i] < 0) crossings += 1;
    }
    const rate = crossings / samples.length;
    const vector = new Float32Array(EMBEDDING_DIM);
    vector[0] = rate * 20;
    vector[1] = 1 - rate * 20;
    vector[2] = 0.1;
    return vector;
  },
};

async function setup(t, { finalize = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-clips-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { raw, db } = createSpeakerSqlite(t);
  const database = Object.create(DatabaseManager.prototype);
  database.db = db;
  raw.prepare("INSERT INTO notes (id, title) VALUES (1, 'Weekly')").run();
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
    ])
  );
  const recordingId = recordings.stage({
    noteId: 1,
    tracks: [{ source: "system", pcmPath, startedAt: T0 }],
  });
  recordings.setTimeline(recordingId, { startMs: T0 });
  if (finalize) await recordings.finalize(recordingId);
  const service = new VoiceClipService({
    database,
    recordings,
    embedder: stubEmbedder,
    clipsDir: path.join(root, "clips"),
  });
  return { raw, database, recordings, recordingId, service, root, pcmPath };
}

const line = (recordingId, timestamp, end, text = "a few words here", source = "system") => ({
  recordingId,
  source,
  timestamp,
  end,
  text,
});

test("selectCleanLines keeps long, solo lines and spreads them", () => {
  const candidates = [
    { start: 0, end: 1000 },
    { start: 2000, end: 7000 },
    { start: 10000, end: 31000 },
    { start: 40000, end: 46000 },
    { start: 50000, end: 56000 },
    { start: 100000, end: 104000 },
  ];
  const others = [{ start: 41000, end: 42000 }];
  const picked = selectCleanLines(candidates, others);
  assert.deepEqual(
    picked.map((entry) => entry.start),
    [2000, 50000, 100000]
  );
  assert.deepEqual(selectCleanLines([{ start: 0, end: 25000 }], []), []);
});

test("clipWindow keeps the middle ten seconds of a long line", () => {
  assert.deepEqual(clipWindow({ start: 0, end: 20000 }), { start: 5000, end: 15000 });
  assert.deepEqual(clipWindow({ start: 0, end: 4000 }), { start: 0, end: 4000 });
});

test("confirming one line creates the person from its clip", { skip }, async (t) => {
  const { raw, recordingId, service } = await setup(t);
  const result = await service.confirm({
    noteId: 1,
    person: { displayName: "Tomas", email: "tomas@example.com" },
    scope: "line",
    lines: [line(recordingId, 0.5, 3.5)],
  });
  assert.equal(result.clipIds.length, 1);
  const profile = raw.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(result.profileId);
  assert.equal(profile.display_name, "Tomas");
  assert.equal(profile.email, "tomas@example.com");
  assert.equal(profile.embedding_version, EMBEDDING_VERSION);
  const [clip] = service.voice.listClips(result.profileId);
  assert.equal(clip.start_ms, T0 + 500);
  assert.equal(clip.end_ms, T0 + 3500);
  assert.ok(fs.statSync(clip.file_path).size > 0);
  assert.deepEqual(
    Array.from(toFloat32(profile.embedding)).slice(0, 3),
    Array.from(toFloat32(clip.embedding)).slice(0, 3)
  );
});

test("a short, silent or talked-over line makes no clip", { skip }, async (t) => {
  const { recordingId, service } = await setup(t);
  const person = { displayName: "Tomas" };
  const short = await service.confirm({
    noteId: 1,
    person,
    lines: [line(recordingId, 0.5, 1.5)],
  });
  assert.equal(short.clipIds.length, 0);
  assert.equal(short.profileId, null);
  const silent = await service.confirm({ noteId: 1, person, lines: [line(recordingId, 8.2, 9.8)] });
  assert.equal(silent.clipIds.length, 0);
  const overlapped = await service.confirm({
    noteId: 1,
    person,
    lines: [line(recordingId, 0.5, 3.5)],
    otherLines: [line(recordingId, 2, 2.8, "mm")],
  });
  assert.equal(overlapped.clipIds.length, 0);
});

test("only talk on the same track, or remote speech under the mic, spoils a line", () => {
  const system = { source: "system", start: 0, end: 5000 };
  const mic = { source: "mic", start: 0, end: 5000 };
  assert.deepEqual(selectCleanLines([system], [{ source: "mic", start: 1000, end: 2000 }]), [
    system,
  ]);
  assert.deepEqual(selectCleanLines([system], [{ source: "system", start: 1000, end: 2000 }]), []);
  assert.deepEqual(selectCleanLines([mic], [{ source: "system", start: 1000, end: 2000 }]), []);
  assert.deepEqual(selectCleanLines([mic], [{ source: "mic", start: 1000, end: 2000 }]), []);
});

test("a remote line with the user's 'mm' on the mic still makes a clip", { skip }, async (t) => {
  const { recordingId, service } = await setup(t);
  const result = await service.confirm({
    noteId: 1,
    person: { displayName: "Tomas" },
    lines: [line(recordingId, 0.5, 3.5)],
    otherLines: [line(recordingId, 2, 2.8, "mm", "mic")],
  });
  assert.equal(result.clipIds.length, 1);
});

test(
  "confirming a whole speaker takes at most three clean clips and skips repeats",
  { skip },
  async (t) => {
    const { recordingId, service } = await setup(t);
    const lines = [
      line(recordingId, 0.2, 3.8),
      line(recordingId, 4.2, 7.8),
      line(recordingId, 10.2, 13.8),
      line(recordingId, 13.85, 13.95),
    ];
    const first = await service.confirm({
      noteId: 1,
      person: { displayName: "Kim" },
      scope: "speaker",
      lines,
    });
    assert.equal(first.clipIds.length, 3);
    const again = await service.confirm({
      noteId: 1,
      person: { profileId: first.profileId, displayName: "Kim" },
      scope: "speaker",
      lines,
    });
    assert.equal(again.clipIds.length, 0);
    assert.equal(service.voice.listClips(first.profileId).length, 3);
  }
);

test(
  "an existing person's legacy voice is replaced by the mean of their clips",
  { skip },
  async (t) => {
    const { raw, recordingId, service } = await setup(t);
    const legacy = new Float32Array(EMBEDDING_DIM);
    legacy[5] = 1;
    const profileId = Number(
      raw
        .prepare(
          "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES ('Tomas', 'tomas@example.com', ?, ?, 4)"
        )
        .run(Buffer.from(legacy.buffer), EMBEDDING_VERSION).lastInsertRowid
    );
    const result = await service.confirm({
      noteId: 1,
      person: { displayName: "Tomas", email: "tomas@example.com" },
      lines: [line(recordingId, 0.5, 3.5)],
    });
    assert.equal(result.profileId, profileId);
    const profile = raw.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
    assert.equal(toFloat32(profile.embedding)[5], 0);
    assert.equal(profile.sample_count, 1);
  }
);

test(
  "a confirmation made while recording is queued and processed after the archive",
  { skip },
  async (t) => {
    const { recordings, service } = await setup(t);
    const liveLine = { source: "system", timestamp: T0 + 60_500, end: T0 + 63_500, text: "later" };
    const queued = await service.confirm({
      noteId: 1,
      person: { displayName: "Olle" },
      lines: [liveLine],
      queueIfMissing: true,
    });
    assert.equal(queued.queued, true);
    assert.equal(service.voice.pendingConfirmations(1).length, 1);
    assert.equal(await service.processPending(1), 0);

    const root = path.dirname(recordings.rootDir);
    const pcm = path.join(root, "second.pcm");
    fs.writeFileSync(pcm, tonePcm([{ seconds: 5, frequency: 330 }]));
    recordings.stage({
      noteId: 1,
      tracks: [{ source: "system", pcmPath: pcm, startedAt: T0 + 60_000 }],
    });
    assert.equal(await service.processPending(1), 1);
    assert.equal(service.voice.pendingConfirmations(1).length, 0);
    const olle = service.database._findSpeakerProfile("Olle", null, null);
    assert.ok(olle);
    assert.equal(service.voice.listClips(olle.id).length, 1);
  }
);

test("a clip can be read while the recording is still staged", { skip }, async (t) => {
  const { recordingId, service } = await setup(t, { finalize: false });
  const result = await service.confirm({
    noteId: 1,
    person: { displayName: "Kim" },
    lines: [line(recordingId, 4.2, 7.8)],
  });
  assert.equal(result.clipIds.length, 1);
});

test(
  "removing the last clip deletes its file, keeps the person and forgets the voice",
  { skip },
  async (t) => {
    const { raw, recordingId, service } = await setup(t);
    const result = await service.confirm({
      noteId: 1,
      person: { displayName: "Kim" },
      lines: [line(recordingId, 4.2, 7.8)],
    });
    const [clipId] = result.clipIds;
    const { data } = service.readClip(clipId);
    assert.ok(data.length > 0);
    const removed = service.removeClip(clipId);
    assert.ok(!fs.existsSync(removed.file_path));
    assert.equal(service.voice.listClips(result.profileId).length, 0);
    const kept = raw.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(result.profileId);
    assert.ok(kept);
    assert.equal(kept.embedding_version, 0);
    assert.equal(service.voice.voiceStates(EMBEDDING_VERSION).get(result.profileId).state, "none");
    assert.equal(service.removeClip(clipId), null);
  }
);

test("You gets the self marker", { skip }, async (t) => {
  const { recordingId, service } = await setup(t);
  const result = await service.confirm({
    noteId: 1,
    person: { isSelf: true, displayName: "You" },
    lines: [line(recordingId, 0.5, 3.5)],
  });
  assert.equal(service.voice.getSelfProfile().id, result.profileId);
});

test("files outside the clip folder are never removed", { skip }, async (t) => {
  const { service, root } = await setup(t);
  const outside = path.join(root, "keep.txt");
  fs.writeFileSync(outside, "x");
  service.removeFiles([outside, path.join(service.clipsDir, "..", "keep.txt")]);
  assert.ok(fs.existsSync(outside));
});

const toneEmbedder = {
  async extractEmbeddingFromSamples(samples) {
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1] < 0 !== samples[i] < 0) crossings += 1;
    }
    const vector = new Float32Array(EMBEDDING_DIM);
    vector[crossings / samples.length < 0.05 ? 0 : 1] = 1;
    return vector;
  },
};

test("naming a whole speaker leaves out lines in another voice", { skip }, async (t) => {
  const { recordingId, service } = await setup(t);
  service.embedder = toneEmbedder;
  const result = await service.confirm({
    noteId: 1,
    person: { displayName: "Kim" },
    scope: "speaker",
    lines: [
      line(recordingId, 0.2, 3.8),
      line(recordingId, 4.2, 7.8),
      line(recordingId, 10.2, 13.8),
    ],
  });
  assert.deepEqual(
    service.voice
      .listClips(result.profileId)
      .map((clip) => clip.start_ms - T0)
      .sort((a, b) => a - b),
    [200, 10200]
  );

  const split = await service.confirm({
    noteId: 1,
    person: { displayName: "Olle" },
    scope: "speaker",
    lines: [line(recordingId, 0.2, 3.8), line(recordingId, 4.2, 7.8)],
  });
  assert.deepEqual(split.clipIds, []);
});

test(
  "a person's known voice decides which of a speaker's lines become clips",
  { skip },
  async (t) => {
    const { recordingId, service } = await setup(t);
    service.embedder = toneEmbedder;
    const first = await service.confirm({
      noteId: 1,
      person: { displayName: "Kim" },
      lines: [line(recordingId, 4.2, 7.8)],
    });
    assert.equal(first.clipIds.length, 1);
    const named = await service.confirm({
      noteId: 1,
      person: { profileId: first.profileId, displayName: "Kim" },
      scope: "speaker",
      lines: [line(recordingId, 0.2, 3.8), line(recordingId, 10.2, 13.8)],
    });
    assert.deepEqual(named.clipIds, []);
    assert.equal(service.voice.listClips(first.profileId).length, 1);
  }
);

test(
  "giving a line to someone else takes its clip away from the first person",
  { skip },
  async (t) => {
    const { recordingId, service } = await setup(t);
    const bob = await service.confirm({
      noteId: 1,
      person: { displayName: "Bob" },
      lines: [line(recordingId, 0.5, 3.5)],
    });
    const [bobClip] = service.voice.listClips(bob.profileId);
    const alice = await service.confirm({
      noteId: 1,
      person: { displayName: "Alice" },
      lines: [line(recordingId, 0.5, 3.5)],
    });
    assert.equal(alice.clipIds.length, 1);
    assert.deepEqual(alice.removedClipIds, [bobClip.id]);
    assert.equal(service.voice.listClips(bob.profileId).length, 0);
    assert.ok(!fs.existsSync(bobClip.file_path));
    assert.equal(service.voice.listClips(alice.profileId).length, 1);

    const again = await service.confirm({
      noteId: 1,
      person: { profileId: alice.profileId, displayName: "Alice" },
      lines: [line(recordingId, 0.5, 3.5)],
    });
    assert.deepEqual(again.removedClipIds, []);
    assert.equal(service.voice.listClips(alice.profileId).length, 1);
  }
);

test("two confirmations of the same line at once make one clip", { skip }, async (t) => {
  const { recordingId, service } = await setup(t);
  const person = { displayName: "Kim" };
  const results = await Promise.all([
    service.confirm({ noteId: 1, person, lines: [line(recordingId, 4.2, 7.8)] }),
    service.confirm({ noteId: 1, person, lines: [line(recordingId, 4.2, 7.8)] }),
  ]);
  assert.equal(results[0].profileId, results[1].profileId);
  assert.equal(service.voice.listClips(results[0].profileId).length, 1);
});
