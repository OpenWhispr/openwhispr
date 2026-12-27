const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  AUDIO_MIME_TYPES,
  providerContentType,
  prepareProviderUpload,
} = require("../../src/helpers/providerUploadAudio");
const { convertToWav, getFFmpegPath, isPcm16Mono16kWav } = require("../../src/helpers/ffmpegUtils");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../../src/constants/uploadAudioFormats.json");

// CI installs with --ignore-scripts, so ffmpeg-static's binary may be absent;
// getFFmpegPath falls back to a system ffmpeg when one is on PATH.
const ffmpegPath = getFFmpegPath();
const withoutFfmpeg = !ffmpegPath && "no ffmpeg binary available";

const FIXTURE_SECONDS = 1;
const PCM16_MONO_16K_BYTES_PER_SECOND = 32000;

// Encoder + muxer that produce a genuine file of each container. AMR and APE
// have decoders but no encoder in ffmpeg-static, so they cannot be fixtured.
const ENCODERS = {
  mpeg: ["-c:a", "mp2", "-f", "mpeg"],
  mpg: ["-c:a", "mp2", "-f", "mpeg"],
  mpga: ["-c:a", "libmp3lame", "-f", "mp3"],
  mp2: ["-c:a", "mp2", "-f", "mp2"],
  mp4: ["-c:a", "aac", "-f", "mp4"],
  m4v: ["-c:a", "aac", "-f", "mp4"],
  m4b: ["-c:a", "aac", "-f", "mp4"],
  mov: ["-c:a", "aac", "-f", "mov"],
  mkv: ["-c:a", "aac", "-f", "matroska"],
  mka: ["-c:a", "aac", "-f", "matroska"],
  "3gp": ["-c:a", "aac", "-f", "3gp"],
  avi: ["-c:a", "libmp3lame", "-f", "avi"],
  wmv: ["-c:a", "wmav2", "-f", "asf"],
  wma: ["-c:a", "wmav2", "-f", "asf"],
  aiff: ["-c:a", "pcm_s16be", "-f", "aiff"],
  aif: ["-c:a", "pcm_s16be", "-f", "aiff"],
  aifc: ["-c:a", "pcm_s16be", "-f", "aiff"],
  caf: ["-c:a", "pcm_s16le", "-f", "caf"],
  ac3: ["-c:a", "ac3", "-f", "ac3"],
  au: ["-c:a", "pcm_s16be", "-f", "au"],
  snd: ["-c:a", "pcm_s16be", "-f", "au"],
  wv: ["-c:a", "wavpack", "-f", "wv"],
};
const UNFIXTURABLE = ["amr", "ape"];

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-provider-upload-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(dir, ext, encoderArgs, extraInputs = []) {
  const file = path.join(dir, `fixture.${ext}`);
  execFileSync(ffmpegPath, [
    "-loglevel",
    "error",
    ...extraInputs,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${FIXTURE_SECONDS}`,
    ...encoderArgs,
    "-y",
    file,
  ]);
  return file;
}

function isMp3(buffer) {
  const id3 = buffer.subarray(0, 3).toString() === "ID3";
  const frameSync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
  return id3 || frameSync;
}

async function decodedSeconds(mp3Path, dir) {
  const wavPath = path.join(dir, `${path.basename(mp3Path)}.wav`);
  await convertToWav(mp3Path, wavPath, { sampleRate: 16000, channels: 1 });
  return (fs.statSync(wavPath).size - 44) / PCM16_MONO_16K_BYTES_PER_SECOND;
}

test("the fixture matrix covers every picker extension the providers do not take natively", () => {
  const transcoded = UPLOAD_AUDIO_EXTENSIONS.filter((ext) => !(ext in AUDIO_MIME_TYPES));
  assert.deepEqual(
    transcoded.filter((ext) => !(ext in ENCODERS)),
    UNFIXTURABLE
  );
  for (const ext of Object.keys(AUDIO_MIME_TYPES)) {
    assert.ok(UPLOAD_AUDIO_EXTENSIONS.includes(ext), `${ext} must stay pickable`);
  }
});

test("provider-native containers upload as-is with their real content type", async (t) => {
  const dir = makeTempDir(t);
  for (const [ext, mime] of Object.entries(AUDIO_MIME_TYPES)) {
    const file = path.join(dir, `recording.${ext.toUpperCase()}`);
    fs.writeFileSync(file, "not inspected");
    const upload = await prepareProviderUpload(file);
    assert.equal(upload.path, file, ext);
    assert.equal(providerContentType(upload.path), mime, ext);
    upload.cleanup();
    assert.ok(fs.existsSync(file), `${ext} cleanup must not touch the user's file`);
  }
});

test(
  "every other picker extension is re-encoded to a mono MP3 the providers accept",
  { skip: withoutFfmpeg },
  async (t) => {
    const dir = makeTempDir(t);
    for (const [ext, encoderArgs] of Object.entries(ENCODERS)) {
      const source = writeFixture(dir, ext, encoderArgs);
      const upload = await prepareProviderUpload(source);

      assert.notEqual(upload.path, source, ext);
      assert.equal(path.extname(upload.path), ".mp3", ext);
      assert.equal(providerContentType(upload.path), "audio/mpeg", ext);
      assert.ok(isMp3(fs.readFileSync(upload.path)), `${ext} output must be MP3 bytes`);

      const seconds = await decodedSeconds(upload.path, dir);
      assert.ok(Math.abs(seconds - FIXTURE_SECONDS) < 0.15, `${ext} decoded to ${seconds}s`);

      upload.cleanup();
      assert.equal(fs.existsSync(upload.path), false, `${ext} temp MP3 must be removed`);
      assert.ok(fs.existsSync(source), `${ext} source must be untouched`);
    }
  }
);

test("a video container keeps only its audio track", { skip: withoutFfmpeg }, async (t) => {
  const dir = makeTempDir(t);
  const source = writeFixture(
    dir,
    "mp4",
    ["-c:v", "mpeg4", "-c:a", "aac", "-shortest", "-f", "mp4"],
    ["-f", "lavfi", "-i", `testsrc=duration=${FIXTURE_SECONDS}:size=64x64:rate=10`]
  );
  const upload = await prepareProviderUpload(source);
  t.after(() => upload.cleanup());

  assert.ok(isMp3(fs.readFileSync(upload.path)));
  const seconds = await decodedSeconds(upload.path, dir);
  assert.ok(Math.abs(seconds - FIXTURE_SECONDS) < 0.15, `decoded to ${seconds}s`);
});

test(
  "a file ffmpeg cannot decode fails loudly instead of reaching the provider",
  { skip: withoutFfmpeg },
  async (t) => {
    const dir = makeTempDir(t);
    const bogus = path.join(dir, "slides.mov");
    fs.writeFileSync(bogus, "this is not a movie");
    await assert.rejects(prepareProviderUpload(bogus), /FFmpeg exited with code/);
  }
);

test(
  "cancelling before the transcode starts rejects with an AbortError",
  { skip: withoutFfmpeg },
  async (t) => {
    const dir = makeTempDir(t);
    const source = writeFixture(dir, "aiff", ENCODERS.aiff);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(prepareProviderUpload(source, { signal: controller.signal }), {
      name: "AbortError",
    });
  }
);

test("prepareProviderUpload removes any partial temp MP3 on conversion failure or abort", async (t) => {
  const Module = require("node:module");
  const { createAbortError } = require("../../src/helpers/abortError");
  const uploadModulePath = require.resolve("../../src/helpers/providerUploadAudio");
  const originalLoad = Module._load;
  const dir = makeTempDir(t);
  const createdPaths = [];
  let failureMode = "error";

  delete require.cache[uploadModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename === uploadModulePath && request === "./safeTempDir") {
      return { getSafeTempDir: () => dir };
    }
    if (parent?.filename === uploadModulePath && request === "./ffmpegUtils") {
      return {
        convertToMp3: async (_source, outputPath) => {
          createdPaths.push(outputPath);
          fs.writeFileSync(outputPath, "partial-mp3-bytes");
          if (failureMode === "abort") throw createAbortError();
          throw new Error("FFmpeg exited with code 1");
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[uploadModulePath];
  });

  const { prepareProviderUpload: isolatedPrepare } = require(uploadModulePath);
  const source = path.join(dir, "recording.mov");
  fs.writeFileSync(source, "input");

  failureMode = "error";
  await assert.rejects(isolatedPrepare(source), { message: "FFmpeg exited with code 1" });
  assert.equal(createdPaths.length, 1);
  assert.equal(fs.existsSync(createdPaths[0]), false, "partial MP3 removed on conversion error");

  failureMode = "abort";
  const controller = new AbortController();
  await assert.rejects(isolatedPrepare(source, { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(createdPaths.length, 2);
  assert.equal(fs.existsSync(createdPaths[1]), false, "partial MP3 removed on abort");
});

test("prepareProviderUpload with convertToWav keeps WAV/MP3/FLAC, enforces size caps, and cleans up safely", async (t) => {
  const Module = require("node:module");
  const { createAbortError } = require("../../src/helpers/abortError");
  const uploadModulePath = require.resolve("../../src/helpers/providerUploadAudio");
  const originalLoad = Module._load;
  const dir = makeTempDir(t);
  const wavCalls = [];
  const mp3Calls = [];
  let wavBytesToWrite = Buffer.from("RIFF....WAVEfmt ");
  let failureMode = null;

  delete require.cache[uploadModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename === uploadModulePath && request === "./safeTempDir") {
      return { getSafeTempDir: () => dir };
    }
    if (parent?.filename === uploadModulePath && request === "./ffmpegUtils") {
      return {
        convertToMp3: async (source, outputPath, options) => {
          mp3Calls.push({ source, outputPath, options });
          fs.writeFileSync(outputPath, "ID3-mp3-fallback");
        },
        convertToWav: async (source, outputPath, options) => {
          wavCalls.push({ source, outputPath, options });
          fs.writeFileSync(outputPath, wavBytesToWrite);
          if (failureMode === "error") throw new Error("FFmpeg exited with code 1");
          if (failureMode === "abort") throw createAbortError();
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[uploadModulePath];
  });

  const { prepareProviderUpload: isolatedPrepare, providerContentType: isolatedMime } = require(
    uploadModulePath
  );

  for (const ext of ["wav", "mp3", "flac"]) {
    const nativeFile = path.join(dir, `clip.${ext}`);
    fs.writeFileSync(nativeFile, "bytes");
    const upload = await isolatedPrepare(nativeFile, { convertToWav: true });
    assert.equal(upload.path, nativeFile, `${ext} passes through untouched`);
    upload.cleanup();
  }
  assert.equal(wavCalls.length, 0);

  const forwardController = new AbortController();
  for (const ext of ["webm", "ogg", "m4a"]) {
    const source = path.join(dir, `clip.${ext}`);
    fs.writeFileSync(source, "bytes");
    const upload = await isolatedPrepare(source, {
      convertToWav: true,
      signal: forwardController.signal,
    });
    assert.notEqual(upload.path, source);
    assert.equal(path.extname(upload.path), ".wav");
    assert.equal(isolatedMime(upload.path), "audio/wav");
    upload.cleanup();
    assert.equal(fs.existsSync(upload.path), false, `temp WAV cleaned up for ${ext}`);
    assert.ok(fs.existsSync(source), `${ext} source untouched`);
  }
  assert.equal(wavCalls.length, 3);
  assert.deepEqual(
    wavCalls.map((c) => ({
      sampleRate: c.options.sampleRate,
      channels: c.options.channels,
      signal: c.options.signal,
    })),
    [
      { sampleRate: 16000, channels: 1, signal: forwardController.signal },
      { sampleRate: 16000, channels: 1, signal: forwardController.signal },
      { sampleRate: 16000, channels: 1, signal: forwardController.signal },
    ]
  );

  // Oversized WAV under a size cap falls back to the original native container
  // (e.g. .m4a) or to MP3 for non-native media (e.g. .mov), deleting the temp WAV.
  wavBytesToWrite = Buffer.alloc(1024);
  const longM4a = path.join(dir, "long.m4a");
  fs.writeFileSync(longM4a, "small-compressed-m4a");
  const nativeFallback = await isolatedPrepare(longM4a, {
    convertToWav: true,
    sizeCapBytes: 512,
  });
  assert.equal(nativeFallback.path, longM4a, "oversized WAV falls back to native .m4a");
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "oversized temp WAV removed");
  assert.equal(mp3Calls.length, 0);

  // Without a size cap (self-hosted), oversized WAV is kept.
  const uncapped = await isolatedPrepare(longM4a, { convertToWav: true, sizeCapBytes: null });
  assert.equal(path.extname(uncapped.path), ".wav");
  uncapped.cleanup();

  const longMov = path.join(dir, "long.mov");
  fs.writeFileSync(longMov, "video-bytes");
  const mp3Fallback = await isolatedPrepare(longMov, {
    convertToWav: true,
    sizeCapBytes: 512,
    signal: forwardController.signal,
  });
  assert.equal(path.extname(mp3Fallback.path), ".mp3", "oversized non-native falls back to MP3");
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "oversized temp WAV removed");
  assert.equal(mp3Calls.length, 1);
  assert.equal(mp3Calls[0].options.signal, forwardController.signal);
  mp3Fallback.cleanup();
  assert.equal(fs.existsSync(mp3Fallback.path), false, "fallback MP3 cleaned up");

  // cleanup() must not throw on Windows EBUSY/EPERM errors when called in finally.
  wavBytesToWrite = Buffer.from("RIFF....WAVEfmt ");
  const cleanupTestUpload = await isolatedPrepare(longM4a, { convertToWav: true });
  const rmSpy = t.mock.method(fs, "rmSync", () => {
    const err = new Error("resource busy");
    err.code = "EBUSY";
    throw err;
  });
  assert.doesNotThrow(() => cleanupTestUpload.cleanup());
  rmSpy.mock.restore();
  fs.rmSync(cleanupTestUpload.path, { force: true });

  const brokenWebm = path.join(dir, "broken.webm");
  fs.writeFileSync(brokenWebm, "bytes");
  failureMode = "error";
  const fallback = await isolatedPrepare(brokenWebm, { convertToWav: true });
  assert.equal(fallback.path, brokenWebm, "native container falls open to source on WAV error");
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "partial WAV removed on fallback");

  const brokenMov = path.join(dir, "broken.mov");
  fs.writeFileSync(brokenMov, "bytes");
  await assert.rejects(isolatedPrepare(brokenMov, { convertToWav: true }), {
    message: "FFmpeg exited with code 1",
  });
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "partial WAV removed on error");

  failureMode = "abort";
  const controller = new AbortController();
  await assert.rejects(
    isolatedPrepare(brokenWebm, { convertToWav: true, signal: controller.signal }),
    { name: "AbortError" }
  );
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "partial WAV removed on abort");

  // Even a non-AbortError thrown after cancellation must not fail open.
  failureMode = "error";
  const abortedController = new AbortController();
  abortedController.abort();
  await assert.rejects(
    isolatedPrepare(brokenWebm, { convertToWav: true, signal: abortedController.signal }),
    { message: "FFmpeg exited with code 1" }
  );
  assert.equal(fs.existsSync(wavCalls.at(-1).outputPath), false, "partial WAV removed");
});

test(
  "prepareProviderUpload with convertToWav transcodes video containers to 16 kHz mono WAV",
  { skip: withoutFfmpeg },
  async (t) => {
    const dir = makeTempDir(t);
    const source = writeFixture(dir, "mov", ENCODERS.mov, [
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:r=2:d=1",
    ]);
    const upload = await prepareProviderUpload(source, { convertToWav: true });
    t.after(() => upload.cleanup());

    assert.equal(path.extname(upload.path), ".wav");
    assert.equal(providerContentType(upload.path), "audio/wav");
    const wavBytes = fs.readFileSync(upload.path);
    assert.equal(isPcm16Mono16kWav(wavBytes), true, "output is 16 kHz mono 16-bit PCM WAV");
  }
);
