const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const { getCoreMlModelDir } = require("../../src/helpers/parakeetCoreMlCatalog");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeZipSpec(zipContent, requiredEntries = ["parakeet_vocab.json"]) {
  return {
    kind: "zip",
    archiveUrl: "https://example.com/orukeet.zip",
    sha256: createHash("sha256").update(zipContent).digest("hex"),
    archiveRoot: "bundle-root",
    expectedSizeBytes: zipContent.length,
    requiredEntries,
  };
}

// Simulates downloadFile assigning and clearing signal.onAbort per attempt.
function writeFileStub(payload) {
  return async (_url, destPath, options) => {
    options.signal.onAbort = () => {};
    fs.writeFileSync(destPath, payload);
    options.signal.onAbort = null;
    options.onProgress?.(options.expectedSize || 1, options.expectedSize || 1);
    return destPath;
  };
}

function abortableFetch() {
  let seenSignal;
  let markStarted;
  const started = new Promise((resolve) => (markStarted = resolve));
  const fetchImpl = (_url, init) => {
    seenSignal = init.signal;
    markStarted();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(new DOMException("The operation was aborted.", "AbortError")),
        { once: true }
      );
    });
  };
  return { fetchImpl, started, getSignal: () => seenSignal };
}

function abortableDitto() {
  let seenSignal;
  let markStarted;
  const started = new Promise((resolve) => (markStarted = resolve));
  const execFileImpl = (_cmd, _args, options, callback) => {
    seenSignal = options.signal;
    markStarted();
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
    return new EventEmitter();
  };
  return { execFileImpl, started, getSignal: () => seenSignal };
}

function loadModules(t, { fetchImpl, downloadFileImpl, execFileImpl, policy, debugLogger } = {}) {
  const realLoad = Module._load;
  const realChildProcess = require("child_process");
  const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
  const downloaderPath = require.resolve("../../src/helpers/parakeetCoreMlDownloader.js");
  const parakeetPath = require.resolve("../../src/helpers/parakeet.js");
  const root = makeTempDir(t, "ow-coreml-test-");

  const electronStub = {
    app: { getPath: () => root, isReady: () => false, isPackaged: false },
    net: { fetch: fetchImpl },
    session: { fromPartition: () => ({ fetch: fetchImpl }) },
  };

  let downloadUtils;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electronStub;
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
    if (request === "./debugLogger" && parent?.filename === parakeetPath && debugLogger) {
      return debugLogger;
    }
    if (request === "./modelDirUtils" && parent?.filename === parakeetPath) {
      return { getModelsDirForService: () => root };
    }
    if (request === "./parakeetCapability" && parent?.filename === parakeetPath) {
      return { assertParakeetSupported() {}, getParakeetCapability: () => ({ supported: true }) };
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
      return { ...realLoad.call(this, request, parent, isMain), isAppleSiliconMac: () => true };
    }
    if (request === "./localModelPolicyGate" && parent?.filename === parakeetPath && policy) {
      return policy;
    }
    return realLoad.call(this, request, parent, isMain);
  };

  for (const p of [downloadUtilsPath, downloaderPath, parakeetPath]) delete require.cache[p];
  downloadUtils = require(downloadUtilsPath);
  const downloader = require(downloaderPath);
  const ParakeetManager = require(parakeetPath);
  Module._load = realLoad;

  t.after(() => {
    for (const p of [parakeetPath, downloaderPath, downloadUtilsPath]) delete require.cache[p];
  });

  const manager = new ParakeetManager();
  manager.isInitialized = true;
  return { downloadUtils, downloader, manager, root };
}

test("hf-tree listing passes a real AbortSignal to fetchJson and promotes staging into coreml", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-hftree-");
  const seenFetchSignals = [];
  const seenDownloadSignals = [];

  const { downloadUtils, downloader } = loadModules(t, {
    fetchImpl: async (url, init) => {
      seenFetchSignals.push({ url, signal: init.signal });
      if (url.endsWith("/tree/main")) {
        return Response.json([
          { path: "Encoder.mlmodelc", type: "directory" },
          { path: "vocab.json", type: "file", size: 12 },
        ]);
      }
      return Response.json([{ path: "Encoder.mlmodelc/model.mil", type: "file", size: 24 }]);
    },
    downloadFileImpl: async (url, destPath, options) => {
      seenDownloadSignals.push(options.signal);
      return writeFileStub("payload")(url, destPath, options);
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
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.signal, signal.nativeSignal);
  }
  assert.deepEqual(seenDownloadSignals, [signal, signal]);
  assert.equal(fs.existsSync(path.join(coreMlDir, "Encoder.mlmodelc/model.mil")), true);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
});

test("aborting during hf-tree listing aborts the fetch AbortSignal and cleans up staging", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-hftree-abort-");
  const pendingFetch = abortableFetch();
  const { downloadUtils, downloader } = loadModules(t, { fetchImpl: pendingFetch.fetchImpl });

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

  await pendingFetch.started;
  assert.ok(pendingFetch.getSignal() instanceof AbortSignal);
  assert.equal(pendingFetch.getSignal().aborted, false);

  abort();
  assert.equal(pendingFetch.getSignal().aborted, true);

  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("aborting during hf-tree file download cancels cleanly and removes staging", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-hftree-file-abort-");
  let markStarted;
  const started = new Promise((resolve) => (markStarted = resolve));

  const { downloadUtils, downloader } = loadModules(t, {
    fetchImpl: async () =>
      Response.json([
        { path: "vocab.json", type: "file", size: 12 },
        { path: "config.json", type: "file", size: 12 },
      ]),
    downloadFileImpl: (url, destPath, options) => {
      if (destPath.endsWith("vocab.json")) return writeFileStub("{}")(url, destPath, options);
      markStarted();
      return new Promise((_resolve, reject) => {
        options.signal.onAbort = () =>
          reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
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

  await assert.rejects(pending, { isAbort: true });
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("zip path passes a real AbortSignal to ditto and promotes extracted bundle", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-zip-");
  const zipContent = Buffer.from("fake-zip-archive");
  const execCalls = [];

  const { downloadUtils, downloader } = loadModules(t, {
    downloadFileImpl: writeFileStub(zipContent),
    execFileImpl: (cmd, args, options, callback) => {
      execCalls.push({ cmd, args, options });
      const extractedRoot = path.join(args[3], "bundle-root");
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
    spec: makeZipSpec(zipContent, ["Encoder.mlpackage", "parakeet_vocab.json"]),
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

test("aborting during ditto extraction aborts execFile AbortSignal after downloadFile clears onAbort", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-zip-abort-");
  const zipContent = Buffer.from("fake-zip-archive");
  const ditto = abortableDitto();

  const { downloadUtils, downloader } = loadModules(t, {
    downloadFileImpl: writeFileStub(zipContent),
    execFileImpl: ditto.execFileImpl,
  });

  const { signal, abort } = downloadUtils.createDownloadSignal();
  const pending = downloader.downloadCoreMlModel({
    modelName: "orukeet-v0.1.0",
    modelDir,
    spec: makeZipSpec(zipContent),
    signal,
  });

  await ditto.started;
  assert.ok(ditto.getSignal() instanceof AbortSignal);
  assert.equal(ditto.getSignal().aborted, false);

  abort();
  assert.equal(ditto.getSignal().aborted, true);

  await assert.rejects(pending, { code: "ABORT_ERR" });
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
  assert.equal(fs.existsSync(getCoreMlModelDir(modelDir)), false);
});

test("aborting during zip SHA-256 verification skips ditto and removes temp files", async (t) => {
  const modelDir = makeTempDir(t, "ow-coreml-zip-hash-abort-");
  const zipContent = Buffer.alloc(1024 * 128, 7);
  let execCalled = false;

  const { downloadUtils, downloader } = loadModules(t, {
    downloadFileImpl: async (_url, destPath) => {
      fs.writeFileSync(destPath, zipContent);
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
      spec: makeZipSpec(zipContent),
      signal,
    }),
    { isAbort: true }
  );

  assert.equal(execCalled, false);
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
  assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
});

test("ParakeetManager maps user cancel to DOWNLOAD_CANCELLED, policy revoke to refusal, and logs real failures", async (t) => {
  // 1. User cancellation during HF listing
  {
    const pendingFetch = abortableFetch();
    const { manager, root } = loadModules(t, { fetchImpl: pendingFetch.fetchImpl });
    const downloading = manager.downloadParakeetModel("parakeet-tdt-110m-en");

    await pendingFetch.started;
    assert.ok(pendingFetch.getSignal() instanceof AbortSignal);
    assert.equal((await manager.cancelDownload()).success, true);
    assert.equal(pendingFetch.getSignal().aborted, true);

    await assert.rejects(downloading, { code: "DOWNLOAD_CANCELLED" });
    assert.equal(manager.currentDownloadProcess, null);
    assert.equal(fs.existsSync(path.join(root, "parakeet-tdt-110m-en", ".coreml-staging")), false);
  }

  // 2. Policy revocation during ditto extraction
  {
    const zipContent = Buffer.from("fake-orukeet-zip");
    const ditto = abortableDitto();
    let revoked = false;
    let abortDownload;

    const { manager, root } = loadModules(t, {
      downloadFileImpl: writeFileStub(zipContent),
      execFileImpl: ditto.execFileImpl,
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

    const modelDir = path.join(root, "orukeet-v0.1.0");
    const downloading = manager._downloadCoreMlParakeetModel(
      "orukeet-v0.1.0",
      modelDir,
      makeZipSpec(zipContent)
    );

    await ditto.started;
    assert.ok(ditto.getSignal() instanceof AbortSignal);
    revoked = true;
    abortDownload();
    assert.equal(ditto.getSignal().aborted, true);

    await assert.rejects(downloading, { code: "POLICY_MODEL_BLOCKED" });
    assert.equal(manager.currentDownloadProcess, null);
    assert.equal(fs.existsSync(path.join(modelDir, ".coreml-staging")), false);
    assert.equal(fs.existsSync(path.join(modelDir, "orukeet-v0.1.0-coreml.zip")), false);
  }

  // 3. Non-abort failures are written to debugLogger.error
  {
    const loggedErrors = [];
    const { manager } = loadModules(t, {
      fetchImpl: async () => Response.json({ error: "upstream error" }, { status: 503 }),
      debugLogger: {
        info() {},
        warn() {},
        debug() {},
        error(message, meta) {
          loggedErrors.push({ message, meta });
        },
      },
    });

    await assert.rejects(manager.downloadParakeetModel("parakeet-tdt-110m-en"), /HTTP 503/);
    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0].meta.modelName, "parakeet-tdt-110m-en");
    assert.match(loggedErrors[0].meta.error, /HTTP 503/);
  }
});
