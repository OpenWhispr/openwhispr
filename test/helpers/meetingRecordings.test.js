const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");
const { MeetingRecordings } = require("../../src/helpers/meetingRecordings.js");
const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock.js");

const ffmpegAvailable = (() => {
  try {
    return fs.existsSync(getFFmpegPath());
  } catch {
    return false;
  }
})();
const skip = ffmpegAvailable ? false : "ffmpeg-static binary not installed in node_modules";

const T0 = 1_765_900_000_000;
const DAY = 24 * 60 * 60 * 1000;

function sinePcm(seconds, frequency = 220, rate = 24000) {
  const buffer = Buffer.alloc(seconds * rate * 2);
  for (let i = 0; i < seconds * rate; i++) {
    buffer.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * frequency * i) / rate)), i * 2);
  }
  return buffer;
}

function setup(t, now = () => T0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-recordings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pcmPath = path.join(root, "capture.pcm");
  fs.writeFileSync(pcmPath, sinePcm(3));
  const recordings = new MeetingRecordings({
    rootDir: path.join(root, "meeting-recordings"),
    ffmpegPath: getFFmpegPath,
    now,
  });
  return { root, pcmPath, recordings };
}

test(
  "a staged recording survives the capture file being deleted and encodes to Opus",
  { skip },
  async (t) => {
    const { pcmPath, recordings } = setup(t);
    const clock = createMeetingCaptureClock();
    clock.append(sinePcm(3), T0);
    const id = recordings.stage({
      noteId: 4,
      sessionId: "s1",
      tracks: [{ source: "system", pcmPath, clock }],
    });
    fs.rmSync(pcmPath);
    recordings.setTimeline(id, { startMs: T0, lineRanges: { "system|0.00": 2 } });
    const manifest = await recordings.finalize(id);
    assert.equal(manifest.status, "ready");
    assert.equal(manifest.startMs, T0);
    assert.equal(manifest.tracks.system.firstSampleAt, T0);
    assert.equal(manifest.tracks.system.durationMs, 3000);
    assert.ok(fs.existsSync(path.join(recordings.rootDir, "4", id, "system.ogg")));
    assert.ok(!fs.existsSync(path.join(recordings.rootDir, "4", id, "system.pcm")));
    assert.deepEqual(
      recordings.listForNote(4).map((entry) => entry.id),
      [id]
    );

    const samples = await recordings.readRange(4, id, "system", 1000, 1000, { format: "f32" });
    assert.ok(Math.abs(samples.length - 16000) < 400);
    const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    assert.ok(peak > 0.1);

    const wav = await recordings.readRange(4, id, "system", 0, 500);
    assert.equal(wav.subarray(0, 4).toString("latin1"), "RIFF");
    assert.equal(await recordings.readRange(4, id, "mic", 0, 500), null);
  }
);

test("a staged recording can be read before it is encoded", { skip }, async (t) => {
  const { pcmPath, recordings } = setup(t);
  const id = recordings.stage({ noteId: 4, tracks: [{ source: "mic", pcmPath, startedAt: T0 }] });
  const samples = await recordings.readRange(4, id, "mic", 0, 1000, { format: "f32" });
  assert.ok(Math.abs(samples.length - 16000) < 400);
});

test("clips are written as their own Opus files", { skip }, async (t) => {
  const { root, pcmPath, recordings } = setup(t);
  const id = recordings.stage({
    noteId: 4,
    tracks: [{ source: "system", pcmPath, startedAt: T0 }],
  });
  await recordings.finalize(id);
  const out = path.join(root, "clips", "1.ogg");
  assert.equal(await recordings.writeClip(4, id, "system", 500, 2000, out), true);
  assert.ok(fs.statSync(out).size > 0);
  assert.equal(await recordings.writeClip(4, id, "mic", 500, 2000, out), false);
});

test("nothing is staged without a note or audio", (t) => {
  const { root, recordings } = setup(t);
  const empty = path.join(root, "empty.pcm");
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.equal(recordings.stage({ noteId: null, tracks: [] }), null);
  assert.equal(
    recordings.stage({ noteId: 4, tracks: [{ source: "system", pcmPath: empty }] }),
    null
  );
  assert.equal(
    recordings.stage({
      noteId: 4,
      tracks: [{ source: "system", pcmPath: path.join(root, "nope") }],
    }),
    null
  );
});

test(
  "the sweep deletes recordings past the retention period, and with Don't keep after 30 days",
  { skip },
  async (t) => {
    let now = T0;
    const { pcmPath, recordings } = setup(t, () => now);
    const old = recordings.stage({
      noteId: 4,
      tracks: [{ source: "system", pcmPath, startedAt: T0 }],
    });
    await recordings.finalize(old);
    now = T0 + 20 * DAY;
    const fresh = recordings.stage({
      noteId: 5,
      tracks: [{ source: "system", pcmPath, startedAt: now }],
    });
    await recordings.finalize(fresh);
    assert.equal(recordings.sweep(30, T0 + 31 * DAY), 1);
    assert.equal(recordings.listForNote(4).length, 0);
    assert.ok(!fs.existsSync(path.join(recordings.rootDir, "4")));
    assert.equal(recordings.listForNote(5).length, 1);
    assert.equal(recordings.sweep(0, T0 + 45 * DAY), 0);
    assert.equal(recordings.listForNote(5).length, 1);
    assert.equal(recordings.sweep(0, T0 + 51 * DAY), 1);
    assert.equal(recordings.listForNote(5).length, 0);
  }
);

test("deleting a note removes its recordings; orphans go too", { skip }, async (t) => {
  const { pcmPath, recordings } = setup(t);
  const a = recordings.stage({ noteId: 4, tracks: [{ source: "system", pcmPath, startedAt: T0 }] });
  const b = recordings.stage({ noteId: 6, tracks: [{ source: "system", pcmPath, startedAt: T0 }] });
  await Promise.all([recordings.finalize(a), recordings.finalize(b)]);
  recordings.deleteNote(4);
  assert.equal(recordings.listForNote(4).length, 0);
  assert.equal(recordings.deleteOrphans([7]), 1);
  assert.equal(recordings.listAll().length, 0);
});

test("a recording deleted while it encodes is not brought back", { skip }, async (t) => {
  const { pcmPath, recordings } = setup(t);
  const id = recordings.stage({
    noteId: 4,
    tracks: [{ source: "system", pcmPath, startedAt: T0 }],
  });
  const ready = recordings.finalize(id);
  recordings.deleteNote(4);
  assert.equal(await ready, null);
  assert.equal(recordings.listForNote(4).length, 0);
});

test("staged recordings left by a quit are encoded at the next start", { skip }, async (t) => {
  const { pcmPath, recordings } = setup(t);
  const id = recordings.stage({
    noteId: 4,
    tracks: [{ source: "system", pcmPath, startedAt: T0 }],
  });
  const restarted = new MeetingRecordings({
    rootDir: recordings.rootDir,
    ffmpegPath: getFFmpegPath,
    now: () => T0,
  });
  assert.equal(await restarted.recover(), 1);
  assert.equal(restarted.getManifest(4, id).status, "ready");
});

test("ids that could escape the folder are refused", (t) => {
  const { recordings } = setup(t);
  assert.equal(recordings.getManifest("..", "x"), null);
  assert.equal(recordings.getManifest(4, "../../etc"), null);
  assert.deepEqual(recordings.listForNote("../x"), []);
});
