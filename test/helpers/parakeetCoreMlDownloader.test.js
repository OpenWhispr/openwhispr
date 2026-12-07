const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const { getCoreMlModelDir } = require("../../src/helpers/parakeetCoreMlCatalog");

function loadCoreMlDownloader(t, { fetchImpl, downloadFileImpl, execFileImpl } = {}) {
  const realLoad = Module._load;
  const realChildProcess = require("child_process");
  const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
  const downloaderPath = require.resolve("../../src/helpers/parakeetCoreMlDownloader.js");

  const electronStub = {
    app: { getPath: () => os.tmpdir(), isReady: () => false, isPackaged: false },
    net: { fetch: fetchImpl },
    session: { fromPartition: () => ({ fetch: fetchImpl }) },
  };

  let downloadUtils;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return electronStub;
    }
    if (request === "child_process" && execFileImpl) {
      return { ...realChildProcess, execFile: execFileImpl };
    }
    if (request === "./downloadUtils" && parent?.filename === downloaderPath && downloadFileImpl) {
      return {
        ...downloadUtils,
        downloadFile: downloadFileImpl,
      };
    }
    return realLoad.call(this, request, parent, isMain);
  };

  delete require.cache[downloadUtilsPath];
  delete require.cache[downloaderPath];
  downloadUtils = require(downloadUtilsPath);
  const downloader = require(downloaderPath);
  Module._load = realLoad;

  t.after(() => {
    delete require.cache[downloaderPath];
    delete require.cache[downloadUtilsPath];
  });

  return { downloadUtils, downloader };
}

function loadParakeetWithCoreMl(t, { fetchImpl, downloadFileImpl, execFileImpl, policy } = {}) {
  const realLoad = Module._load;
  const realChildProcess = require("child_process");
  const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
  const downloaderPath = require.resolve("../../src/helpers/parakeetCoreMlDownloader.js");
  const parakeetPath = require.resolve("../../src/helpers/parakeet.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-parakeet-"));

  const electronStub = {
    app: { getPath: () => root, isReady: () => false, isPackaged: false },
    net: { fetch: fetchImpl },
    session: { fromPartition: () => ({ fetch: fetchImpl }) },
  };

  let downloadUtils;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return electronStub;
    }
    if (request === "child_process" && execFileImpl) {
      return { ...realChildProcess, execFile: execFileImpl };
    }
    if (request === "./downloadUtils" && parent?.filename === downloaderPath && downloadFileImpl) {
      return { ...downloadUtils, downloadFile: downloadFileImpl };
    }
    if (request === "./downloadUtils" && parent?.filename === parakeetPath) {
      return {
        ...downloadUtils,
        checkDiskSpace: async () => ({ ok: true, availableBytes: 10_000_000_000 }),
      };
    }
    if (request === "./modelDirUtils" && parent?.filename === parakeetPath) {
      return { getModelsDirForService: () => root };
    }
    if (request === "./parakeetCapability" && parent?.filename === parakeetPath) {
      return {
        assertParakeetSupported() {},
        getParakeetCapability: () => ({ supported: true }),
      };
    }
    if (request === "./parakeetServer" && parent?.filename === parakeetPath) {
      return class {
        constructor() {
          this.coreMlServer = { isAvailable: () => true };
        }
        isModelDownloaded() {
          return false;
        }
        isAvailable() {
          return false;
        }
        getServerStatus() {
          return {};
        }
      };
    }
    if (request === "./parakeetCoreMlCatalog" && parent?.filename === parakeetPath) {
      const catalog = realLoad.call(this, request, parent, isMain);
      return { ...catalog, isAppleSiliconMac: () => true };
    }
    if (request === "./localModelPolicyGate" && parent?.filename === parakeetPath && policy) {
      return policy;
    }
    return realLoad.call(this, request, parent, isMain);
  };

  delete require.cache[downloadUtilsPath];
  delete require.cache[downloaderPath];
  delete require.cache[parakeetPath];
  downloadUtils = require(downloadUtilsPath);
  require(downloaderPath);
  const ParakeetManager = require(parakeetPath);
  Module._load = realLoad;

  t.after(() => {
    delete require.cache[parakeetPath];
    delete require.cache[downloaderPath];
    delete require.cache[downloadUtilsPath];
    fs.rmSync(root, { recursive: true, force: true });
  });

  const manager = new ParakeetManager();
  manager.isInitialized = true;
  return { manager, root };
}

test("hf-tree listing passes a real AbortSignal to fetchJson and promotes staging into coreml", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-hftree-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  const seenFetchSignals = [];
  const seenDownloadSignals = [];

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    fetchImpl: async (url, init) => {
      seenFetchSignals.push({ url, signal: init.signal });
      if (url.endsWith("/tree/main")) {
        return Response.json([
          { path: "Encoder.mlmodelc", type: "directory" },
          { path: "vocab.json", type: "file", size: 12 },
        ]);
      }
      if (url.includes("/tree/main/Encoder.mlmodelc?recursive=true")) {
        return Response.json([{ path: "Encoder.mlmodelc/model.mil", type: "file", size: 24 }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    downloadFileImpl: async (_url, destPath, options) => {
      seenDownloadSignals.push(options.signal);
      // Simulate downloadFile assigning and clearing onAbort per file.
      options.signal.onAbort = () => {};
      fs.writeFileSync(destPath, "payload");
      options.signal.onAbort = null;
      options.onProgress?.(options.expectedSize || 1, options.expectedSize || 1);
      return destPath;
    },
  });

  const { signal } = downloadUtils.createDownloadSignal();
  const coreMlDir = await downloader.downloadCoreMlModel({
    modelName: "parakeet-tdt-110m-en",
    modelDir,
    spec: {
      kind: "hf-tree",
      hfRepo: "org/test-coreml",
      expectedSizeBytes: 36,
      requiredEntries: ["Encoder.mlmodelc", "vocab.json"],
    },
    signal,
  });

  assert.equal(coreMlDir, getCoreMlModelDir(modelDir));
  assert.equal(seenFetchSignals.length, 2);
  for (const call of seenFetchSignals) {
    assert.ok(call.signal instanceof AbortSignal, `fetch for ${call.url} must get an AbortSignal`);
    assert.equal(call.signal, signal.nativeSignal);
  }
  assert.equal(seenDownloadSignals.length, 2);
  assert.equal(seenDownloadSignals[0], signal);
  assert.equal(fs.existsSync(path.join(coreMlDir, "Encoder.mlmodelc/model.mil")), true);
  assert.equal(fs.existsSync(path.join(coreMlDir, "vocab.json")), true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
});

test("aborting during hf-tree listing aborts the fetch AbortSignal and cleans up staging", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-hftree-abort-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  let fetchSignal;
  let fetchStarted;
  const started = new Promise((resolve) => (fetchStarted = resolve));

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    fetchImpl: (_url, init) => {
      fetchSignal = init.signal;
      fetchStarted();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          },
          { once: true }
        );
      });
    },
  });

  const { signal, abort } = downloadUtils.createDownloadSignal();
  const pending = downloader.downloadCoreMlModel({
    modelName: "parakeet-tdt-110m-en",
    modelDir,
    spec: {
      kind: "hf-tree",
      hfRepo: "org/test-coreml",
      expectedSizeBytes: 36,
      requiredEntries: ["vocab.json"],
    },
    signal,
  });

  await started;
  assert.ok(fetchSignal instanceof AbortSignal);
  assert.equal(fetchSignal.aborted, false);

  abort();
  assert.equal(fetchSignal.aborted, true);

  await assert.rejects(pending, (err) => err.isAbort === true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("aborting during hf-tree file download cancels cleanly and removes staging", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-hftree-file-abort-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  let fileDownloadStarted;
  const started = new Promise((resolve) => (fileDownloadStarted = resolve));

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    fetchImpl: async () =>
      Response.json([
        { path: "vocab.json", type: "file", size: 12 },
        { path: "config.json", type: "file", size: 12 },
      ]),
    downloadFileImpl: (_url, destPath, options) => {
      if (destPath.endsWith("vocab.json")) {
        options.signal.onAbort = () => {};
        fs.writeFileSync(destPath, "{}");
        options.signal.onAbort = null;
        return Promise.resolve(destPath);
      }
      fileDownloadStarted();
      return new Promise((_resolve, reject) => {
        options.signal.onAbort = () => {
          reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
        };
      });
    },
  });

  const { signal, abort } = downloadUtils.createDownloadSignal();
  const pending = downloader.downloadCoreMlModel({
    modelName: "parakeet-tdt-110m-en",
    modelDir,
    spec: {
      kind: "hf-tree",
      hfRepo: "org/test-coreml",
      expectedSizeBytes: 24,
      requiredEntries: ["vocab.json", "config.json"],
    },
    signal,
  });

  await started;
  abort();

  await assert.rejects(pending, (err) => err.isAbort === true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("aborting before or during zip SHA-256 verification skips ditto and removes temp files", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-zip-hash-abort-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  const zipContent = Buffer.alloc(1024 * 128, 7);
  const expectedSha256 = createHash("sha256").update(zipContent).digest("hex");
  let execCalled = false;

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    downloadFileImpl: async (_url, destPath) => {
      fs.writeFileSync(destPath, zipContent);
      // Abort right as downloadFile completes so verifyFileSha256 observes signal.aborted.
      abort();
      return destPath;
    },
    execFileImpl: () => {
      execCalled = true;
      return new EventEmitter();
    },
  });

  const { signal, abort } = downloadUtils.createDownloadSignal();
  await assert.rejects(
    downloader.downloadCoreMlModel({
      modelName: "orukeet-v0.1.0",
      modelDir,
      spec: {
        kind: "zip",
        archiveUrl: "https://example.com/orukeet.zip",
        sha256: expectedSha256,
        archiveRoot: "bundle-root",
        expectedSizeBytes: zipContent.length,
        requiredEntries: ["parakeet_vocab.json"],
      },
      signal,
    }),
    (err) => err.isAbort === true
  );

  assert.equal(execCalled, false);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("zip path passes a real AbortSignal to ditto and survives downloadFile clearing onAbort", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-zip-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  const zipContent = Buffer.from("fake-zip-archive");
  const expectedSha256 = createHash("sha256").update(zipContent).digest("hex");
  const execCalls = [];

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    downloadFileImpl: async (_url, destPath, options) => {
      options.signal.onAbort = () => {};
      fs.writeFileSync(destPath, zipContent);
      options.signal.onAbort = null;
      return destPath;
    },
    execFileImpl: (cmd, args, options, callback) => {
      execCalls.push({ cmd, args, options });
      const destDir = args[3];
      const extractedRoot = path.join(destDir, "bundle-root");
      fs.mkdirSync(path.join(extractedRoot, "Encoder.mlpackage"), { recursive: true });
      fs.writeFileSync(path.join(extractedRoot, "parakeet_vocab.json"), "{}");
      queueMicrotask(() => callback(null));
      return new EventEmitter();
    },
  });

  const { signal } = downloadUtils.createDownloadSignal();
  const coreMlDir = await downloader.downloadCoreMlModel({
    modelName: "orukeet-v0.1.0",
    modelDir,
    spec: {
      kind: "zip",
      archiveUrl: "https://example.com/orukeet.zip",
      sha256: expectedSha256,
      archiveRoot: "bundle-root",
      expectedSizeBytes: zipContent.length,
      requiredEntries: ["Encoder.mlpackage", "parakeet_vocab.json"],
    },
    signal,
  });

  assert.equal(coreMlDir, getCoreMlModelDir(modelDir));
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].cmd, "ditto");
  assert.ok(execCalls[0].options.signal instanceof AbortSignal);
  assert.equal(execCalls[0].options.signal, signal.nativeSignal);
  assert.equal(fs.existsSync(path.join(coreMlDir, "parakeet_vocab.json")), true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
});

test("aborting during ditto extraction aborts execFile AbortSignal even after downloadFile cleared onAbort", async (t) => {
  const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-zip-abort-"));
  t.after(() => fs.rmSync(modelDir, { recursive: true, force: true }));

  const zipContent = Buffer.from("fake-zip-archive");
  const expectedSha256 = createHash("sha256").update(zipContent).digest("hex");
  let unzipSignal;
  let unzipStarted;
  const started = new Promise((resolve) => (unzipStarted = resolve));

  const { downloadUtils, downloader } = loadCoreMlDownloader(t, {
    downloadFileImpl: async (_url, destPath, options) => {
      options.signal.onAbort = () => {};
      fs.writeFileSync(destPath, zipContent);
      options.signal.onAbort = null;
      return destPath;
    },
    execFileImpl: (_cmd, _args, options, callback) => {
      unzipSignal = options.signal;
      unzipStarted();
      const child = new EventEmitter();
      options.signal.addEventListener(
        "abort",
        () => {
          const abortErr = Object.assign(new Error("The operation was aborted"), {
            name: "AbortError",
            code: "ABORT_ERR",
          });
          callback(abortErr);
        },
        { once: true }
      );
      return child;
    },
  });

  const { signal, abort } = downloadUtils.createDownloadSignal();
  const pending = downloader.downloadCoreMlModel({
    modelName: "orukeet-v0.1.0",
    modelDir,
    spec: {
      kind: "zip",
      archiveUrl: "https://example.com/orukeet.zip",
      sha256: expectedSha256,
      archiveRoot: "bundle-root",
      expectedSizeBytes: zipContent.length,
      requiredEntries: ["parakeet_vocab.json"],
    },
    signal,
  });

  await started;
  assert.ok(unzipSignal instanceof AbortSignal);
  assert.equal(unzipSignal.aborted, false);

  abort();
  assert.equal(unzipSignal.aborted, true);

  await assert.rejects(pending, (err) => err.isAbort === true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("ParakeetManager maps user cancellation during CoreML listing to DOWNLOAD_CANCELLED and cleans staging", async (t) => {
  let fetchSignal;
  let fetchStarted;
  const started = new Promise((resolve) => (fetchStarted = resolve));

  const { manager, root } = loadParakeetWithCoreMl(t, {
    fetchImpl: (_url, init) => {
      fetchSignal = init.signal;
      fetchStarted();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      });
    },
  });

  const downloading = manager.downloadParakeetModel("parakeet-tdt-110m-en");
  await started;
  assert.ok(fetchSignal instanceof AbortSignal);

  const cancelResult = await manager.cancelDownload();
  assert.equal(cancelResult.success, true);
  assert.equal(fetchSignal.aborted, true);

  await assert.rejects(downloading, { code: "DOWNLOAD_CANCELLED" });
  assert.equal(manager.currentDownloadProcess, null);
  assert.equal(fs.existsSync(path.join(root, "parakeet-tdt-110m-en", ".coreml-staging")), false);
});

test("ParakeetManager surfaces policy refusal when policy revokes a CoreML ditto extraction", async (t) => {
  const zipContent = Buffer.from("fake-orukeet-zip");
  let revoked = false;
  let abortDownload;
  let unzipStarted;
  const started = new Promise((resolve) => (unzipStarted = resolve));
  let unzipSignal;

  const { manager, root } = loadParakeetWithCoreMl(t, {
    downloadFileImpl: async (_url, destPath, options) => {
      options.signal.onAbort = () => {};
      fs.writeFileSync(destPath, zipContent);
      options.signal.onAbort = null;
      return destPath;
    },
    execFileImpl: (_cmd, _args, options, callback) => {
      unzipSignal = options.signal;
      unzipStarted();
      const child = new EventEmitter();
      options.signal.addEventListener(
        "abort",
        () =>
          callback(
            Object.assign(new Error("The operation was aborted"), {
              name: "AbortError",
              code: "ABORT_ERR",
            })
          ),
        { once: true }
      );
      return child;
    },
    policy: {
      runLocalModelOperation: (_owner, _scope, _model, run) => run(),
      isLocalModelPolicyRefusal: (error) => error?.code === "POLICY_MODEL_BLOCKED",
      assertLocalModelOperation() {
        if (revoked) {
          throw Object.assign(new Error("Blocked by policy"), { code: "POLICY_MODEL_BLOCKED" });
        }
      },
      localModelOperationSignal: (_owner, signal) => signal,
      bindLocalModelDownload(_owner, abort) {
        abortDownload = abort;
        return () => {};
      },
    },
  });

  // Override sha256 check via direct _downloadCoreMlParakeetModel call with matching digest
  const spec = {
    kind: "zip",
    archiveUrl: "https://example.com/orukeet.zip",
    sha256: createHash("sha256").update(zipContent).digest("hex"),
    archiveRoot: "orukeet-r3-coreml-baseline",
    expectedSizeBytes: zipContent.length,
    requiredEntries: ["parakeet_vocab.json"],
  };
  const modelDir = path.join(root, "orukeet-v0.1.0");
  const downloading = manager._downloadCoreMlParakeetModel("orukeet-v0.1.0", modelDir, spec);

  await started;
  assert.ok(unzipSignal instanceof AbortSignal);

  revoked = true;
  abortDownload();
  assert.equal(unzipSignal.aborted, true);

  await assert.rejects(downloading, { code: "POLICY_MODEL_BLOCKED" });
  assert.equal(manager.currentDownloadProcess, null);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
});
