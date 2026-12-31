const test = require("node:test");
const assert = require("node:assert/strict");

const { buildWhisperSpawnEnv } = require("../../src/helpers/whisperServer");

const baseEnv = { PATH: "/usr/bin", LD_LIBRARY_PATH: "/opt/lib", TRANSCRIPTION_GPU_UUID: "GPU-1" };

// ggml installs its uncaught-exception handler from a static initializer that
// asserts it isn't installed already. On Windows a ggml DLL loaded, unloaded and
// loaded again at the same address trips it (GGML_ASSERT(prev !=
// ggml_uncaught_exception), 0xC0000409). The handler only prints a backtrace,
// which ggml doesn't implement on Windows, so turning it off costs nothing there.
test("turns ggml's backtrace handler off on Windows", () => {
  const env = buildWhisperSpawnEnv({
    serverBinaryDir: "C:\\app\\resources\\bin",
    usingCuda: false,
    platform: "win32",
    baseEnv: { PATH: "C:\\Windows" },
  });
  assert.equal(env.GGML_NO_BACKTRACE, "1");
  assert.equal(env.PATH, "C:\\app\\resources\\bin;C:\\Windows");
  assert.ok(env.TEMP && env.TEMP === env.TMP);
});

// On macOS and Linux the handler prints a real backtrace (lldb, gdb or
// execinfo), so those keep it.
for (const platform of ["darwin", "linux"]) {
  test(`keeps ggml's backtraces on ${platform}`, () => {
    const env = buildWhisperSpawnEnv({
      serverBinaryDir: "/app/bin",
      usingCuda: false,
      platform,
      baseEnv,
    });
    assert.equal(env.GGML_NO_BACKTRACE, undefined);
    assert.equal(env.PATH, "/app/bin:/usr/bin");
    assert.equal(env.LD_LIBRARY_PATH, "/opt/lib");
    assert.equal(env.CUDA_VISIBLE_DEVICES, undefined);
  });
}

test("a CUDA build on Linux gets its folder on the library path and the pinned GPU", () => {
  const env = buildWhisperSpawnEnv({
    serverBinaryDir: "/data/bin/whisper-cuda",
    usingCuda: true,
    platform: "linux",
    baseEnv,
  });
  assert.equal(env.LD_LIBRARY_PATH, "/data/bin/whisper-cuda:/opt/lib");
  assert.equal(env.CUDA_DEVICE_ORDER, "PCI_BUS_ID");
  assert.equal(env.CUDA_VISIBLE_DEVICES, "GPU-1");
});

// Overlapping CUDA kernels can lose some or all of the text on RTX 50-series
// cards (#3215). The bundled server can be a CUDA build too (#2168), so this
// can't depend on the CUDA pack being in use.
for (const platform of ["linux", "win32"]) {
  for (const usingCuda of [true, false]) {
    const server = usingCuda ? "the CUDA pack" : "the bundled server";
    test(`stops CUDA kernels from overlapping on ${platform} with ${server}`, () => {
      const env = buildWhisperSpawnEnv({
        serverBinaryDir: "/app/bin",
        usingCuda,
        platform,
        baseEnv,
      });
      assert.equal(env.GGML_CUDA_PDL, "0");
    });
  }
}

test("does not modify the environment it copies", () => {
  const source = { PATH: "C:\\Windows" };
  buildWhisperSpawnEnv({
    serverBinaryDir: "C:\\bin",
    usingCuda: true,
    platform: "win32",
    baseEnv: source,
  });
  assert.deepEqual(source, { PATH: "C:\\Windows" });
});

// whisper-server runs FFmpeg to convert uploads, so its folder leads PATH,
// joined with the target platform's separator like the rest.
test("puts FFmpeg's folder first on PATH with the platform's separator", () => {
  const windows = buildWhisperSpawnEnv({
    serverBinaryDir: "C:\\app\\resources\\bin",
    ffmpegDir: "C:\\app\\ffmpeg",
    usingCuda: false,
    platform: "win32",
    baseEnv: { PATH: "C:\\Windows" },
  });
  assert.equal(windows.PATH, "C:\\app\\ffmpeg;C:\\app\\resources\\bin;C:\\Windows");

  const linux = buildWhisperSpawnEnv({
    serverBinaryDir: "/app/bin",
    ffmpegDir: "/app/ffmpeg",
    usingCuda: false,
    platform: "linux",
    baseEnv,
  });
  assert.equal(linux.PATH, "/app/ffmpeg:/app/bin:/usr/bin");
});

// The real _doStart, with a script standing in for whisper-server that records
// the environment it was started with. POSIX only: Windows can't run a script
// as an executable.
test(
  "starts whisper-server with buildWhisperSpawnEnv's environment",
  { skip: process.platform === "win32" && "spawns a shell-script stand-in" },
  async (t) => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const WhisperServerManager = require("../../src/helpers/whisperServer");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-spawn-env-"));
    const binary = path.join(dir, "whisper-server");
    const envFile = path.join(dir, "env.json");
    fs.writeFileSync(
      binary,
      `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));\n`,
      { mode: 0o755 }
    );
    const modelPath = path.join(dir, "ggml-tiny.bin");
    fs.writeFileSync(modelPath, "");

    const manager = new WhisperServerManager();
    manager.getServerBinaryPath = () => binary;
    manager.getFFmpegPath = () => null;
    manager.waitForReady = async () => {
      const child = manager.process;
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
      manager.ready = true;
    };
    t.after(async () => {
      await manager.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await manager._doStart(modelPath, {});

    assert.deepEqual(
      JSON.parse(fs.readFileSync(envFile, "utf8")),
      buildWhisperSpawnEnv({ serverBinaryDir: dir, usingCuda: false })
    );
  }
);
