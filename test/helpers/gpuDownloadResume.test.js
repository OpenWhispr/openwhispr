const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const assetName = "pack.tar.gz";
const chunkSize = 16;

async function download(root, phase) {
  const bytes = fs.readFileSync(path.join(root, assetName));
  const interrupted = phase === "first" || phase === "second";
  const offset = phase === "second" ? chunkSize : phase === "resume" ? 2 * chunkSize : 0;
  const request = new EventEmitter();
  const headers = {};
  request.setHeader = (name, value) => {
    headers[name] = value;
  };
  request.abort = () => {};
  request.end = () => {
    assert.notEqual(phase, "complete", "a completed transfer needs no new request");
    assert.equal(headers.Range, offset ? `bytes=${offset}-` : undefined);
    const response = new PassThrough();
    response.statusCode = offset ? 206 : 200;
    response.headers = { "content-length": String(bytes.length - offset) };
    request.emit("response", response);
    response.end(bytes.subarray(offset, interrupted ? offset + chunkSize : bytes.length));
  };
  require.cache[require.resolve("electron")] = {
    exports: {
      app: { getPath: () => path.join(root, "app"), isReady: () => false },
      session: { fromPartition: () => ({}) },
      net: { request: () => request },
    },
  };
  const GpuBinaryManager = require("../../src/helpers/gpuBinaryManager");
  const pack = { assetName, binaryName: "server", outputName: "server" };
  const manager = new GpuBinaryManager({
    name: "Test pack",
    dirName: "test-pack",
    assets: { [`${process.platform}-${process.arch}`]: pack },
  });
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  manager._resolveAsset = async () => ({
    asset: { name: assetName, size: bytes.length, browser_download_url: assetName, digest },
    version: phase === "updated" ? "v2" : "v1",
  });
  const savedBytes = phase === "complete" ? bytes.length : offset;
  const needed = Math.ceil(bytes.length * GpuBinaryManager.DISK_SPACE_MULTIPLIER) - savedBytes;
  let freeBytes = needed - 1;
  fs.promises.statfs = async () => ({ bavail: freeBytes, bsize: 1 });
  // A refusal must preserve the partial archive for a retry once space is available.
  await assert.rejects(manager.download(), /Not enough disk space/);
  freeBytes = needed;
  if (interrupted) {
    // Quit after the partial write has flushed, before the downloader can retry.
    const createWriteStream = fs.createWriteStream;
    fs.createWriteStream = (...args) =>
      createWriteStream(...args).once("finish", () => process.exit(0));
  }
  if (phase === "quitBeforeInstall") manager._verifyDigest = () => process.exit(0);
  await manager.download();
  assert.equal(fs.readFileSync(manager.getBinaryPath(), "utf8"), "complete server");
}

if (process.argv[2] === "download") {
  download(process.argv[3], process.argv[4]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  for (const [name, phases] of [
    ["GPU download resumes after two exits", ["first", "second", "resume"]],
    ["a changed release discards the old partial", ["first", "updated"]],
    [
      "a completed archive is reused after an exit before installation",
      ["quitBeforeInstall", "complete"],
    ],
  ]) {
    test(name, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpu-resume-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const temp = path.join(root, "tmp");
      fs.mkdirSync(temp);
      fs.writeFileSync(path.join(root, "server"), "complete server");
      await require("tar").c({ cwd: root, file: path.join(root, assetName), gzip: true }, [
        "server",
      ]);
      for (const phase of phases) {
        execFileSync(process.execPath, [__filename, "download", root, phase], {
          env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, ProgramData: temp },
          timeout: 15_000,
        });
      }
      assert.deepEqual(fs.readdirSync(path.join(root, "app", "bin")), ["test-pack"]);
      assert.ok(!fs.readdirSync(root, { recursive: true }).some((name) => name.endsWith(".tmp")));
    });
  }
}
