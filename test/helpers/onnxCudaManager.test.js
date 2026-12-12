const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const OnnxCudaManager = require("../../src/helpers/onnxCudaManager");
const { PACK_VERSION, REQUIRED_LIBRARIES, PINNED_WHEELS, isDirectMlBundled, ensureSonameSymlinks } =
  OnnxCudaManager;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-onnx-cuda-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

test("PINNED_WHEELS carries 6 Linux x64 NVIDIA CUDA 13 / cuDNN 9 wheels with valid sha256", () => {
  assert.equal(PINNED_WHEELS.length, 6);
  for (const wheel of PINNED_WHEELS) {
    assert.match(wheel.sha256, /^[a-f0-9]{64}$/);
    assert.ok(wheel.size > 0);
    assert.ok(wheel.url.startsWith("https://files.pythonhosted.org/packages/"));
  }
});

test("isSupported is true only on linux-x64", () => {
  assert.equal(new OnnxCudaManager({ platform: "linux", arch: "x64" }).isSupported(), true);
  assert.equal(new OnnxCudaManager({ platform: "linux", arch: "arm64" }).isSupported(), false);
  assert.equal(new OnnxCudaManager({ platform: "win32", arch: "x64" }).isSupported(), false);
  assert.equal(new OnnxCudaManager({ platform: "darwin", arch: "arm64" }).isSupported(), false);
});

test("isDirectMlBundled checks win32 onnxruntime-node DirectML.dll path", () => {
  assert.equal(isDirectMlBundled({ platform: "linux", arch: "x64" }), false);
  const seen = [];
  const exists = isDirectMlBundled({
    platform: "win32",
    arch: "x64",
    resolvePkg: () => "/fake/node_modules/onnxruntime-node/package.json",
    fsImpl: {
      existsSync: (p) => {
        seen.push(p);
        return p.endsWith(path.join("win32", "x64", "DirectML.dll"));
      },
    },
  });
  assert.equal(exists, true);
  assert.ok(seen.length >= 1);
});

test("ensureSonameSymlinks creates major-version symlinks from patch-versioned .so files", async (t) => {
  if (process.platform === "win32") return;
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, "libcublas.so.13.1.0.3"), "elf");
  fs.writeFileSync(path.join(dir, "libcudnn.so.9"), "existing");
  fs.writeFileSync(path.join(dir, "libcudnn.so.9.13.0"), "elf");

  await ensureSonameSymlinks(dir);

  assert.equal(fs.lstatSync(path.join(dir, "libcublas.so.13")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(dir, "libcublas.so.13")), "libcublas.so.13.1.0.3");
  assert.equal(fs.lstatSync(path.join(dir, "libcudnn.so.9")).isSymbolicLink(), false);
});

test("download verifies sha256, extracts libs, creates symlinks, writes manifest, and swaps atomically", async (t) => {
  const userData = makeTempDir(t);
  const payloadA = Buffer.from("fake-wheel-a");
  const payloadB = Buffer.from("fake-wheel-b");
  const wheels = [
    {
      name: "wheel-a",
      version: "1.0.0",
      fileName: "wheel_a.whl",
      size: payloadA.length,
      sha256: sha256(payloadA),
      url: "https://example.test/wheel_a.whl",
    },
    {
      name: "wheel-b",
      version: "2.0.0",
      fileName: "wheel_b.whl",
      size: payloadB.length,
      sha256: sha256(payloadB),
      url: "https://example.test/wheel_b.whl",
    },
  ];
  const progressEvents = [];
  const downloads = [];
  const manager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    requiredLibraries: ["libcudart.so.13", "libcudnn.so.9"],
    checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
    downloadFile: async (url, dest, opts) => {
      downloads.push(url);
      const data = url.endsWith("wheel_a.whl") ? payloadA : payloadB;
      fs.writeFileSync(dest, data);
      opts.onProgress?.(data.length, data.length);
    },
    extractWheel: async (wheelPath, stagingDir) => {
      // A standard Windows account cannot create the Linux SONAME symlinks.
      const [soname, version] = wheelPath.endsWith("wheel_a.whl")
        ? ["libcudart.so.13", ".0.96"]
        : ["libcudnn.so.9", ".13.0"];
      const library = process.platform === "win32" ? soname : soname + version;
      fs.writeFileSync(path.join(stagingDir, library), "so");
      return [library];
    },
  });

  assert.equal(manager.isDownloaded(), false);
  assert.equal(manager.needsUpdate(), false);

  const res = await manager.download((done, total) => progressEvents.push([done, total]));
  assert.deepEqual(res, { version: PACK_VERSION });
  assert.equal(manager.isDownloaded(), true);
  assert.equal(manager.needsUpdate(), false);
  assert.equal(manager.getCudaLibDir(), path.join(userData, "bin", "onnx-cuda"));
  assert.equal(downloads.length, 2);
  assert.ok(progressEvents.length >= 2);
  assert.equal(fs.existsSync(path.join(manager.binDir, "libcudart.so.13")), true);
  assert.equal(fs.existsSync(path.join(manager.binDir, "libcudnn.so.9")), true);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(manager.binDir, ".pack-manifest.json"), "utf8")
  );
  assert.equal(manifest.packVersion, PACK_VERSION);

  const del = await manager.delete();
  assert.equal(del.success, true);
  assert.equal(manager.isDownloaded(), false);
  assert.equal(fs.existsSync(manager.binDir), false);
});

test("download rejects corrupted wheel sha256 and cleans up wheel file", async (t) => {
  const userData = makeTempDir(t);
  const wheels = [
    {
      name: "wheel-a",
      version: "1.0.0",
      fileName: "wheel_a.whl",
      size: 10,
      sha256: "a".repeat(64),
      url: "https://example.test/wheel_a.whl",
    },
  ];
  const manager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    requiredLibraries: ["libcudart.so.13"],
    checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
    downloadFile: async (_url, dest) => {
      fs.writeFileSync(dest, Buffer.from("corrupted!"));
    },
    extractWheel: async () => [],
  });

  await assert.rejects(() => manager.download(), /failed integrity check/);
  assert.equal(manager.isDownloaded(), false);
});

test("needsUpdate detects older manifest version or missing required libraries", (t) => {
  const userData = makeTempDir(t);
  const manager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    requiredLibraries: ["libcudart.so.13", "libcudnn.so.9"],
  });

  fs.mkdirSync(manager.binDir, { recursive: true });
  fs.writeFileSync(
    path.join(manager.binDir, ".pack-manifest.json"),
    JSON.stringify({ packVersion: "older-v0" })
  );
  assert.equal(manager.isDownloaded(), false);
  assert.equal(manager.needsUpdate(), true);

  // .custom-build sentinel overrides manifest check
  fs.writeFileSync(path.join(manager.binDir, ".custom-build"), "");
  assert.equal(manager.isDownloaded(), true);
  assert.equal(manager.needsUpdate(), false);
});

test("ONNX_CUDA_LIB_DIR env override reports bundledGpu and bypasses userData pack", (t) => {
  const overrideDir = makeTempDir(t);
  const userData = makeTempDir(t);
  const manager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    env: { ONNX_CUDA_LIB_DIR: overrideDir },
  });

  assert.equal(manager.isBundledGpu(), true);
  assert.equal(manager.isDownloaded(), true);
  assert.equal(manager.getCudaLibDir(), overrideDir);
  assert.equal(manager.needsUpdate(), false);
  assert.ok(REQUIRED_LIBRARIES.includes("libcudnn.so.9"));
});

test("download resumes valid cached wheels in staging and redownloads corrupted ones", async (t) => {
  const userData = makeTempDir(t);
  const payloadA = Buffer.from("cached-valid-wheel-a");
  const payloadB = Buffer.from("fresh-wheel-b");
  const wheels = [
    {
      name: "wheel-a",
      version: "1.0.0",
      fileName: "wheel_a.whl",
      size: payloadA.length,
      sha256: sha256(payloadA),
      url: "https://example.test/wheel_a.whl",
    },
    {
      name: "wheel-b",
      version: "1.0.0",
      fileName: "wheel_b.whl",
      size: payloadB.length,
      sha256: sha256(payloadB),
      url: "https://example.test/wheel_b.whl",
    },
  ];
  const downloadedUrls = [];
  const manager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    requiredLibraries: ["libcudart.so.13"],
    checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
    downloadFile: async (url, dest) => {
      downloadedUrls.push(url);
      fs.writeFileSync(dest, url.endsWith("wheel_a.whl") ? payloadA : payloadB);
    },
    extractWheel: async (_wheelPath, stagingDir) => {
      fs.writeFileSync(path.join(stagingDir, "libcudart.so.13"), "so");
      return ["libcudart.so.13"];
    },
  });

  // Pre-seed a valid wheel_a and a corrupted wheel_b in staging/.wheels
  const wheelsDir = path.join(manager.stagingDir, ".wheels");
  fs.mkdirSync(wheelsDir, { recursive: true });
  fs.writeFileSync(path.join(wheelsDir, "wheel_a.whl"), payloadA);
  fs.writeFileSync(path.join(wheelsDir, "wheel_b.whl"), Buffer.from("corrupted-partial"));

  await manager.download();
  assert.deepEqual(downloadedUrls, ["https://example.test/wheel_b.whl"]);
  assert.equal(manager.isDownloaded(), true);
});

test("download rejects insufficient disk space, respects .custom-build, supports cancellation, and cleans staging on missing libs", async (t) => {
  const userData = makeTempDir(t);
  const payload = Buffer.from("wheel-payload");
  const wheels = [
    {
      name: "wheel-a",
      version: "1.0.0",
      fileName: "wheel_a.whl",
      size: 100_000_000,
      sha256: sha256(payload),
      url: "https://example.test/wheel_a.whl",
    },
  ];

  // Insufficient disk space
  const lowDiskManager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    checkDiskSpace: async () => ({ ok: false, availableBytes: 10_000_000 }),
  });
  await assert.rejects(() => lowDiskManager.download(), /Not enough disk space/);

  // Cancel when idle returns false
  assert.equal(lowDiskManager.cancelDownload().success, false);

  // Cancel mid-download aborts cleanly
  const cancelManager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
    downloadFile: (_url, _dest, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.nativeSignal.addEventListener("abort", () => {
          reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
        });
        setImmediate(() => {
          const res = cancelManager.cancelDownload();
          assert.equal(res.success, true);
        });
      }),
  });
  await assert.rejects(() => cancelManager.download(), /Download cancelled by user/);
  assert.equal(cancelManager.isDownloading(), false);

  // Missing required libraries fails and cleans up staging directory
  const missingLibManager = new OnnxCudaManager({
    platform: "linux",
    arch: "x64",
    getUserData: () => userData,
    wheels,
    requiredLibraries: ["libcudnn.so.9"],
    checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
    downloadFile: async (_url, dest) => fs.writeFileSync(dest, payload),
    extractWheel: async () => [],
  });
  await assert.rejects(
    () => missingLibManager.download(),
    /missing required libraries: libcudnn\.so\.9/
  );
  assert.equal(fs.existsSync(missingLibManager.stagingDir), false);

  // .custom-build sentinel skips download unless FORCE_OVERWRITE_CUSTOM=1
  fs.mkdirSync(missingLibManager.binDir, { recursive: true });
  fs.writeFileSync(path.join(missingLibManager.binDir, ".custom-build"), "");
  assert.deepEqual(await missingLibManager.download(), { version: "custom", skipped: true });
});
