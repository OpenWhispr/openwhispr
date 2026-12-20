const test = require("node:test");
const assert = require("node:assert/strict");

const { buildWhisperSpawnEnv } = require("../../src/helpers/whisperServer");

const baseEnv = { PATH: "/usr/bin", DYLD_LIBRARY_PATH: "/opt/lib" };

test("puts the server's folder first on PATH and keeps the rest of the environment", () => {
  const env = buildWhisperSpawnEnv({ serverBinaryDir: "/app/bin", baseEnv });
  assert.equal(env.PATH, "/app/bin:/usr/bin");
  assert.equal(env.DYLD_LIBRARY_PATH, "/opt/lib");
});

test("does not modify the environment it copies", () => {
  const source = { PATH: "/usr/bin" };
  buildWhisperSpawnEnv({ serverBinaryDir: "/app/bin", baseEnv: source });
  assert.deepEqual(source, { PATH: "/usr/bin" });
});

// whisper-server runs FFmpeg to convert uploads, so its folder leads PATH.
test("puts FFmpeg's folder first on PATH", () => {
  const env = buildWhisperSpawnEnv({
    serverBinaryDir: "/app/bin",
    ffmpegDir: "/app/ffmpeg",
    baseEnv,
  });
  assert.equal(env.PATH, "/app/ffmpeg:/app/bin:/usr/bin");
});

// The real _doStart, with a script standing in for whisper-server that records
// the environment it was started with.
test("starts whisper-server with buildWhisperSpawnEnv's environment", async (t) => {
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
    buildWhisperSpawnEnv({ serverBinaryDir: dir })
  );
});
