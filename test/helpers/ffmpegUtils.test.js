const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseFfmpegDuration,
  parseWavFormat,
  isPcm16Mono16kWav,
  wavToFloat32Samples,
  splitAudioFile,
  convertToPcm16,
  convertToWav,
  mergeAudioSegments,
  getFFmpegPath,
} = require("../../src/helpers/ffmpegUtils");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../../src/constants/uploadAudioFormats.json");
const { wavHeader, pcm16Mono16kWav, insertWavChunk } = require("./harness/wavFixtures");

test("parseFfmpegDuration reads the input duration from ffmpeg output", () => {
  const stderr = "Input #0, mp3, from 'recording.mp3':\n  Duration: 01:13:00.25, start: 0.000000";
  assert.equal(parseFfmpegDuration(stderr), 4380.25);
});

test("parseFfmpegDuration returns null when ffmpeg reports no duration", () => {
  assert.equal(parseFfmpegDuration("Duration: N/A"), null);
  assert.equal(parseFfmpegDuration(""), null);
});

test("isPcm16Mono16kWav accepts only what the local engines decode as-is", () => {
  assert.equal(isPcm16Mono16kWav(wavHeader()), true);
  assert.equal(isPcm16Mono16kWav(wavHeader({ sampleRate: 48000 })), false);
  assert.equal(isPcm16Mono16kWav(wavHeader({ channels: 2 })), false);
  assert.equal(isPcm16Mono16kWav(wavHeader({ audioFormat: 3, bitsPerSample: 32 })), false);
  assert.equal(isPcm16Mono16kWav(Buffer.from("not a wav")), false);
});

const samples = [-32768, -16384, 0, 16384, 32767];
const wav = pcm16Mono16kWav(samples);
for (const [name, input] of [
  ["no metadata", wav],
  ["zero-length metadata", insertWavChunk(wav, "JUNK", Buffer.alloc(0), 12)],
  ["even-length metadata", insertWavChunk(wav, "JUNK", Buffer.from([1, 2]), 12)],
  ["odd-length metadata before fmt", insertWavChunk(wav, "JUNK", Buffer.from([42]), 12)],
  ["odd-length metadata before data", insertWavChunk(wav, "JUNK", Buffer.from([42]), 36)],
  ["three-byte metadata", insertWavChunk(wav, "JUNK", Buffer.from([1, 2, 3]), 36)],
  [
    "consecutive odd-length chunks",
    insertWavChunk(
      insertWavChunk(wav, "JUNK", Buffer.from([42]), 12),
      "JUNK",
      Buffer.from([7]),
      12
    ),
  ],
]) {
  test(`WAV chunk traversal preserves format and samples with ${name}`, () => {
    assert.deepEqual(parseWavFormat(input), {
      audioFormat: 1,
      channels: 1,
      sampleRate: 16000,
      bitsPerSample: 16,
    });
    assert.equal(isPcm16Mono16kWav(input), true);
    const decoded = wavToFloat32Samples(input);
    assert.equal(decoded.length, samples.length * 4);
    assert.deepEqual(
      samples.map((_, index) => decoded.readFloatLE(index * 4)),
      samples.map((sample) => sample / 32768)
    );
  });
}

test("wavToFloat32Samples decodes what a cut-off WAV still holds", () => {
  const samples = [1000, -2000, 3000, -4000];
  const complete = pcm16Mono16kWav(samples);
  // Drops the last sample and half of the one before it.
  const decoded = wavToFloat32Samples(complete.subarray(0, complete.length - 3));
  assert.deepEqual(
    [0, 1].map((index) => decoded.readFloatLE(index * 4)),
    [1000 / 32768, -2000 / 32768]
  );
  assert.equal(decoded.length, 2 * 4);
});

test("wavToFloat32Samples decodes a streamed WAV with no known length", () => {
  const streamed = pcm16Mono16kWav([1000, -2000]);
  streamed.writeUInt32LE(0xffffffff, 40);
  const decoded = wavToFloat32Samples(streamed);
  assert.equal(decoded.length, 2 * 4);
  assert.deepEqual(
    [0, 1].map((index) => decoded.readFloatLE(index * 4)),
    [1000 / 32768, -2000 / 32768]
  );
});

test("wavToFloat32Samples handles a 0-sample 44-byte WAV and rejects malformed fmt/bit-depth", () => {
  const emptyWav = pcm16Mono16kWav([]);
  assert.equal(emptyWav.length, 44);
  assert.equal(wavToFloat32Samples(emptyWav).length, 0);

  const truncatedFmt = emptyWav.subarray(0, 28);
  assert.equal(parseWavFormat(truncatedFmt), null);
  assert.throws(() => wavToFloat32Samples(truncatedFmt), /Truncated WAV fmt chunk/);

  const zeroBits = Buffer.from(pcm16Mono16kWav([1000]));
  zeroBits.writeUInt16LE(0, 34);
  assert.throws(() => wavToFloat32Samples(zeroBits), /Unsupported WAV bit depth: 0/);

  const twentyFourBits = Buffer.from(pcm16Mono16kWav([1000]));
  twentyFourBits.writeUInt16LE(24, 34);
  assert.throws(() => wavToFloat32Samples(twentyFourBits), /Unsupported WAV bit depth: 24/);
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ffmpegPath = getFFmpegPath();

test(
  "Sarvam and speaker detection use the same default audio track",
  { skip: !ffmpegPath },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-default-track-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, "meeting.mkv");
    execFileSync(ffmpegPath, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=900:sample_rate=16000",
      "-t",
      "1",
      "-map",
      "0:a",
      "-map",
      "1:a",
      "-c:a",
      "pcm_s16le",
      "-disposition:a:0",
      "0",
      "-disposition:a:1",
      "default",
      source,
    ]);
    const pcm = path.join(dir, "transcription.pcm");
    const wav = path.join(dir, "diarization.wav");
    await convertToPcm16(source, pcm);
    await convertToWav(source, wav);
    const samples = fs.readFileSync(pcm);
    const diarizationSamples = fs.readFileSync(wav).subarray(-32000);
    assert.ok(diarizationSamples.some((sample) => sample !== 0));
    assert.ok(samples.equals(diarizationSamples), "transcription must decode the default track");
  }
);

// ffmpeg -i with no output exits non-zero; the stream listing is on stderr.
function streamsOf(file) {
  try {
    execFileSync(ffmpegPath, ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    return error.stderr.toString();
  }
  return "";
}

// Without -vn ffmpeg maps the video track, encodes every frame to PNG and
// embeds one in the first piece (13.4 s vs 0.36 s for 2 min of 720p WebM). It
// also copies the file's tags into every piece: a user's titles, comments or a
// phone video's location would ride along to the provider, and a large tag
// makes an end-of-file sliver look like real audio.
test(
  "audio-only splitting keeps video frames and file tags out of every piece",
  { skip: !ffmpegPath && "no ffmpeg binary available" },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-split-audio-only-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, "screen.mp4");
    execFileSync(ffmpegPath, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2.5:size=64x64:rate=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2.5",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-shortest",
      "-metadata",
      "title=Board meeting",
      "-metadata",
      `comment=${"x".repeat(10_000)}`,
      "-f",
      "mp4",
      "-y",
      source,
    ]);
    const out = path.join(dir, "pieces");
    fs.mkdirSync(out);

    const { chunkPaths } = await splitAudioFile(source, out, {
      segmentDuration: 1,
      audioOnly: true,
    });

    assert.ok(chunkPaths.length >= 2, `expected several pieces, got ${chunkPaths.length}`);
    for (const piece of chunkPaths) {
      const name = path.basename(piece);
      const info = streamsOf(piece);
      assert.doesNotMatch(info, /Video:/, `${name} carries a video frame`);
      assert.doesNotMatch(info, /Board meeting/, `${name} carries the file's tags`);
    }
  }
);

test(
  "every upload format this ffmpeg can write passes the self-contained-media allow-list",
  { skip: !ffmpegPath && "no ffmpeg binary available" },
  async (t) => {
    const { spawnSync } = require("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-ffmpeg-formats-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const written = [];
    for (const extension of UPLOAD_AUDIO_EXTENSIONS) {
      const source = path.join(dir, `tone.${extension}`);
      const tone = ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"];
      if (spawnSync(ffmpegPath, ["-y", ...tone, source]).status !== 0) continue;
      written.push(extension);
      await assert.doesNotReject(
        convertToPcm16(source, path.join(dir, `${extension}.pcm`)),
        `.${extension} is rejected`
      );
    }
    for (const extension of ["ac3", "au", "wv"]) assert.ok(written.includes(extension));
  }
);

test(
  "mergeAudioSegments stages segment files in the private temp dir with mode 0600 and cleans up",
  { skip: !ffmpegPath && "no ffmpeg binary available" },
  async (t) => {
    const safeTempPath = require.resolve("../../src/helpers/safeTempDir");
    const previousTmpdir = process.env.TMPDIR;
    const sharedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "ow-merge-shared-"));
    if (process.platform !== "win32") fs.chmodSync(sharedTemp, 0o1777);
    process.env.TMPDIR = sharedTemp;
    delete require.cache[safeTempPath];
    t.after(() => {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      delete require.cache[safeTempPath];
      fs.rmSync(sharedTemp, { recursive: true, force: true });
    });

    const fixtureDir = fs.mkdtempSync(path.join(sharedTemp, "fixture-"));
    const clipPath = path.join(fixtureDir, "clip.webm");
    execFileSync(ffmpegPath, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.2",
      "-c:a",
      "libopus",
      "-y",
      clipPath,
    ]);
    const clipBuffer = fs.readFileSync(clipPath);

    let mergeDir = null;
    const writtenSegments = [];
    const realMkdtempSync = fs.mkdtempSync;
    const realWriteFileSync = fs.writeFileSync;
    t.mock.method(fs, "mkdtempSync", (prefix, ...args) => {
      const created = realMkdtempSync(prefix, ...args);
      if (path.basename(created).startsWith("openwhispr-audio-merge-")) mergeDir = created;
      return created;
    });
    t.mock.method(fs, "writeFileSync", (filePath, data, options) => {
      if (mergeDir && path.dirname(filePath) === mergeDir) {
        writtenSegments.push({ filePath, mode: options?.mode });
      }
      return realWriteFileSync(filePath, data, options);
    });

    const merged = await mergeAudioSegments([
      { buffer: clipBuffer, mimeType: "audio/webm" },
      { buffer: clipBuffer, mimeType: "audio/webm" },
    ]);

    const expectedParent = require(safeTempPath).getSafeTempDir();
    assert.ok(merged.length > 0);
    assert.ok(mergeDir);
    assert.equal(path.dirname(mergeDir), expectedParent);
    if (process.platform !== "win32") {
      assert.notEqual(expectedParent, sharedTemp);
      assert.equal(fs.lstatSync(expectedParent).mode & 0o777, 0o700);
    }
    assert.equal(writtenSegments.length, 2);
    for (const seg of writtenSegments) assert.equal(seg.mode, 0o600);
    assert.equal(fs.existsSync(mergeDir), false, "merge temp directory is cleaned up");
  }
);

test(
  "splitAudioFile emits 16 kHz mono WAV chunks when outputFormat is wav",
  { skip: !ffmpegPath && "no ffmpeg binary available" },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-ffmpeg-wav-split-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, "long.webm");
    execFileSync(ffmpegPath, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2.5",
      "-c:a",
      "libopus",
      "-y",
      source,
    ]);
    const out = path.join(dir, "wav-pieces");
    fs.mkdirSync(out);

    const { chunkPaths } = await splitAudioFile(source, out, {
      segmentDuration: 1,
      audioOnly: true,
      outputFormat: "wav",
    });

    assert.ok(chunkPaths.length >= 2, `expected several WAV pieces, got ${chunkPaths.length}`);
    for (const piece of chunkPaths) {
      assert.equal(path.extname(piece), ".wav");
      const header = fs.readFileSync(piece).subarray(0, 12);
      assert.equal(header.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(header.subarray(8, 12).toString("ascii"), "WAVE");
      assert.equal(isPcm16Mono16kWav(fs.readFileSync(piece)), true);
    }
  }
);
