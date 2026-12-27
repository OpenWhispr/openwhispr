const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const catalog = require("../../src/helpers/parakeetCoreMlCatalog");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedCoreMlInstall(modelDir, entries, receiptSha256 = null) {
  const coreMlDir = catalog.getCoreMlModelDir(modelDir);
  fs.mkdirSync(coreMlDir, { recursive: true });
  for (const entry of entries) {
    if (entry.endsWith(".json")) {
      fs.writeFileSync(path.join(coreMlDir, entry), '{"version":"old"}');
    } else {
      fs.mkdirSync(path.join(coreMlDir, entry), { recursive: true });
      fs.writeFileSync(path.join(coreMlDir, entry, "weight.bin"), "old-weights");
    }
  }
  if (receiptSha256) {
    fs.writeFileSync(
      path.join(coreMlDir, catalog.INSTALL_RECEIPT_FILE),
      JSON.stringify({ sha256: receiptSha256 }) + "\n"
    );
  }
  return coreMlDir;
}

function loadUpgradeHarness(
  t,
  {
    appleSilicon = true,
    downloadFileImpl,
    execFileImpl,
    fetchImpl = async () => new Response("offline", { status: 503 }),
    diskSpaceOk = true,
  } = {}
) {
  const realLoad = Module._load;
  const realChildProcess = require("node:child_process");
  const root = makeTempDir(t, "ow-bg-upgrade-");

  const catalogPath = require.resolve("../../src/helpers/parakeetCoreMlCatalog.js");
  const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
  const downloaderPath = require.resolve("../../src/helpers/parakeetCoreMlDownloader.js");
  const serverPath = require.resolve("../../src/helpers/parakeetServer.js");
  const parakeetPath = require.resolve("../../src/helpers/parakeet.js");

  const electronStub = {
    app: { getPath: () => root, isReady: () => false, isPackaged: false },
    net: { fetch: fetchImpl },
    session: { fromPartition: () => ({ fetch: fetchImpl }) },
  };

  let downloadUtils;
  let patchedCatalog;

  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electronStub;
    if (request === "child_process" && execFileImpl) {
      return { ...realChildProcess, execFile: execFileImpl };
    }
    if (request === "./parakeetCoreMlCatalog") {
      return patchedCatalog;
    }
    if (request === "./downloadUtils" && parent?.filename === downloaderPath && downloadFileImpl) {
      return { ...downloadUtils, downloadFile: downloadFileImpl };
    }
    if (request === "./downloadUtils" && parent?.filename === parakeetPath) {
      return {
        ...downloadUtils,
        ...(downloadFileImpl ? { downloadFile: downloadFileImpl } : {}),
        cleanupStaleDownloads: async () => {},
        checkDiskSpace: async () => ({
          ok: diskSpaceOk,
          availableBytes: diskSpaceOk ? 20_000_000_000 : 100_000_000,
        }),
      };
    }
    if (request === "./modelDirUtils") {
      return {
        getModelsDirForService: () => root,
        isModelFileReadable: (file) => fs.existsSync(file),
      };
    }
    if (request === "./parakeetCapability") {
      return { assertParakeetSupported() {}, getParakeetCapability: () => ({ supported: true }) };
    }
    if (request === "./installedModels") {
      return {
        rememberInstalledModel() {},
        forgetInstalledModels() {},
        pruneInstalledModels() {},
      };
    }
    if (request === "./modelArchiveIntegrity") {
      return {
        validateModelArchive: async () => {},
        extractModelArchive: async () => {},
      };
    }
    return realLoad.call(this, request, parent, isMain);
  };

  for (const p of [catalogPath, downloadUtilsPath, downloaderPath, serverPath, parakeetPath]) {
    delete require.cache[p];
  }
  const rawCatalog = require(catalogPath);
  patchedCatalog = {
    ...rawCatalog,
    isAppleSiliconMac: () => appleSilicon,
  };
  downloadUtils = require(downloadUtilsPath);
  require(downloaderPath);
  require(serverPath);
  const ParakeetManager = require(parakeetPath);
  Module._load = realLoad;

  t.after(() => {
    for (const p of [parakeetPath, serverPath, downloaderPath, downloadUtilsPath, catalogPath]) {
      delete require.cache[p];
    }
  });

  const manager = new ParakeetManager();
  manager.logDependencyStatus = async () => {};
  return { manager, root, patchedCatalog };
}

test("needsCoreMlBundleUpgrade detects legacy receiptless and mismatched Ribbon 1 installs", (t) => {
  const modelDir = makeTempDir(t, "ow-receipt-check-");
  const spec = catalog.getCoreMlModelSpec("openwhispr-ribbon-1");

  assert.equal(catalog.needsCoreMlBundleUpgrade("openwhispr-ribbon-1", modelDir), false);

  // Dec 7 install without .install-receipt.json needs background upgrade
  seedCoreMlInstall(modelDir, spec.requiredEntries, null);
  assert.equal(catalog.isCoreMlBundleDownloaded("openwhispr-ribbon-1", modelDir), true);
  assert.equal(catalog.needsCoreMlBundleUpgrade("openwhispr-ribbon-1", modelDir), true);

  // Older sidecar sha256 also triggers upgrade
  fs.writeFileSync(
    path.join(modelDir, "download-manifest.json"),
    JSON.stringify({
      artifacts: { coreml: { [spec.manifestArtifact]: { archive_sha256: "7".repeat(64) } } },
    })
  );
  assert.equal(catalog.needsCoreMlBundleUpgrade("openwhispr-ribbon-1", modelDir), true);

  // Matching receipt clears the upgrade flag
  fs.writeFileSync(
    path.join(catalog.getCoreMlModelDir(modelDir), catalog.INSTALL_RECEIPT_FILE),
    JSON.stringify({ sha256: spec.sha256 }) + "\n"
  );
  assert.equal(catalog.needsCoreMlBundleUpgrade("openwhispr-ribbon-1", modelDir), false);
});

test("background CoreML upgrade keeps Ribbon 1 usable during download and reloads only when idle", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const realSpec = catalog.getCoreMlModelSpec(ribbonId);
  const fakeZip = Buffer.from("updated-ribbon-1-coreml-zip");
  const fakeSha = createHash("sha256").update(fakeZip).digest("hex");

  let releaseDownload;
  const downloadStarted = new Promise((resolve) => {
    releaseDownload = resolve;
  });
  let finishDownload;
  const downloadGate = new Promise((resolve) => {
    finishDownload = resolve;
  });

  const { manager, root, patchedCatalog } = loadUpgradeHarness(t, {
    appleSilicon: true,
    downloadFileImpl: async (_url, destPath) => {
      releaseDownload();
      await downloadGate;
      fs.writeFileSync(destPath, fakeZip);
      return destPath;
    },
    execFileImpl: (_cmd, args, _options, callback) => {
      const destRoot = path.join(args[3], realSpec.archiveRoot);
      fs.mkdirSync(destRoot, { recursive: true });
      for (const entry of realSpec.requiredEntries) {
        if (entry.endsWith(".json")) {
          fs.writeFileSync(path.join(destRoot, entry), '{"version":"new"}');
        } else {
          fs.mkdirSync(path.join(destRoot, entry), { recursive: true });
          fs.writeFileSync(path.join(destRoot, entry, "weight.bin"), "new-weights");
        }
      }
      queueMicrotask(() => callback(null));
      return new EventEmitter();
    },
  });

  // Override spec sha256/size to match our in-memory zip fixture
  const originalSpec = patchedCatalog.COREML_MODEL_CATALOG[ribbonId];
  patchedCatalog.COREML_MODEL_CATALOG[ribbonId] = {
    ...originalSpec,
    sha256: fakeSha,
    expectedSizeBytes: fakeZip.length,
  };
  t.after(() => {
    patchedCatalog.COREML_MODEL_CATALOG[ribbonId] = originalSpec;
    clearTimeout(manager.serverManager.coreMlReloadTimer);
  });

  const modelDir = path.join(root, ribbonId);
  seedCoreMlInstall(modelDir, realSpec.requiredEntries, null);

  let starts = 0;
  let reloads = 0;
  manager.serverManager.coreMlServer.isAvailable = () => true;
  manager.serverManager.coreMlServer.start = async (name, dir) => {
    starts++;
    manager.serverManager.coreMlServer.ready = true;
    manager.serverManager.coreMlServer.process = { pid: 12345 };
    manager.serverManager.coreMlServer.modelName = name;
    manager.serverManager.coreMlServer.modelDir = dir;
    return true;
  };
  manager.serverManager.coreMlServer.reload = async () => {
    if (manager.serverManager.coreMlServer.activeTranscriptions.size > 0) return false;
    reloads++;
    return true;
  };

  // Startup resolves immediately and pre-warms the existing model without waiting for download
  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  assert.equal(starts, 1, "existing model pre-warmed immediately");

  await downloadStarted;

  // While background download is in flight: model stays downloaded, no UI spinner, no foreground lock
  const midStatus = await manager.checkModelStatus(ribbonId);
  assert.equal(midStatus.downloaded, true);
  assert.equal(midStatus.isDownloading, false);
  assert.equal(manager.currentDownloadProcess, null);
  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"old"}'
  );

  // Simulate an active dictation when the upgrade finishes extracting
  const releaseDictation = manager.serverManager.coreMlServer.reserveTranscription();
  const upgradePromise = manager.backgroundUpgradeProcess.promise;
  finishDownload();
  await upgradePromise;

  // Files on disk are atomically upgraded with receipt, while active dictation was NOT interrupted
  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"new"}'
  );
  assert.equal(catalog.readInstalledCoreMlSha256(ribbonId, modelDir), fakeSha);
  assert.equal(reloads, 0, "server never reloads while a dictation is active");
  assert.equal(fs.existsSync(path.join(modelDir, ".coreml-previous")), false);

  // Release dictation and trigger scheduled idle reload
  releaseDictation();
  clearTimeout(manager.serverManager.coreMlReloadTimer);
  await manager.serverManager.coreMlServer.reload(ribbonId, catalog.getCoreMlModelDir(modelDir));
  assert.equal(reloads, 1, "server reloads cleanly once idle");

  // Next startup sees matching receipt and schedules no background upgrade
  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  assert.equal(manager.backgroundUpgradeProcess, null);
});

test("failed background upgrade leaves existing Ribbon 1 bundle untouched and working", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const realSpec = catalog.getCoreMlModelSpec(ribbonId);

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: true,
    downloadFileImpl: async () => {
      throw new Error("Network offline");
    },
  });

  const modelDir = path.join(root, ribbonId);
  seedCoreMlInstall(modelDir, realSpec.requiredEntries, null);
  manager.serverManager.coreMlServer.isAvailable = () => true;
  manager.serverManager.coreMlServer.start = async () => true;

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  await manager.backgroundUpgradeProcess?.promise;

  assert.equal(catalog.isCoreMlBundleDownloaded(ribbonId, modelDir), true);
  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"old"}'
  );
  assert.equal(manager.backgroundUpgradeProcess, null);
});

test("foreground delete cancels an in-flight background upgrade cleanly", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const realSpec = catalog.getCoreMlModelSpec(ribbonId);

  let downloadStartedResolve;
  const downloadStarted = new Promise((resolve) => {
    downloadStartedResolve = resolve;
  });

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: true,
    downloadFileImpl: (_url, _destPath, { signal }) => {
      downloadStartedResolve();
      return new Promise((_resolve, reject) => {
        signal.onAbort = () =>
          reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
      });
    },
  });

  const modelDir = path.join(root, ribbonId);
  seedCoreMlInstall(modelDir, realSpec.requiredEntries, null);
  manager.serverManager.coreMlServer.isAvailable = () => true;
  manager.serverManager.coreMlServer.start = async () => true;

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  await downloadStarted;

  const del = await manager.deleteParakeetModel(ribbonId);
  assert.equal(del.success, true);
  assert.equal(del.deleted, true);
  assert.equal(fs.existsSync(modelDir), false);
  assert.equal(manager.backgroundUpgradeProcess, null);
});

test("background ONNX upgrade stages extraction while wsServer is busy and swaps only when idle", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const onnxFiles = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"];

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: false,
    downloadFileImpl: async (_url, destPath) => {
      fs.writeFileSync(destPath, "fake-onnx-tar");
      return destPath;
    },
  });

  const modelDir = path.join(root, ribbonId);
  fs.mkdirSync(modelDir, { recursive: true });
  for (const file of onnxFiles) {
    fs.writeFileSync(path.join(modelDir, file), "old-onnx");
  }

  manager._runTarExtract = async (_archive, dest) => {
    const sub = path.join(
      dest,
      catalog.DESKTOP_ONNX_MODEL_UPGRADES[ribbonId].extractDir || "sherpa-onnx-ribbon-1-int8"
    );
    fs.mkdirSync(sub, { recursive: true });
    for (const file of onnxFiles) {
      fs.writeFileSync(path.join(sub, file), "new-onnx");
    }
  };

  let wsStops = 0;
  let wsStarts = 0;
  manager.serverManager.wsServer.isAvailable = () => true;
  manager.serverManager.wsServer.start = async (name, dir) => {
    wsStarts++;
    manager.serverManager.wsServer.ready = true;
    manager.serverManager.wsServer.process = { pid: 999 };
    manager.serverManager.wsServer.modelName = name;
    manager.serverManager.wsServer.modelDir = dir;
  };
  manager.serverManager.wsServer.stop = async () => {
    wsStops++;
    manager.serverManager.wsServer.ready = false;
    manager.serverManager.wsServer.process = null;
  };

  // Hold an active transcription on wsServer during startup
  const releaseWsDictation = manager.serverManager.wsServer.reserveTranscription();

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  assert.equal(wsStarts, 1);

  const upgradePromise = manager.backgroundUpgradeProcess.promise;
  // Give staging time to reach _waitForIdleWsServer while dictation is active
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(wsStops, 0, "wsServer is never stopped while a dictation is active");
  assert.equal(fs.readFileSync(path.join(modelDir, "tokens.txt"), "utf8"), "old-onnx");

  releaseWsDictation();
  await upgradePromise;

  assert.equal(wsStops, 1, "wsServer stopped cleanly once idle for file swap");
  assert.equal(wsStarts, 2, "wsServer warmed back up immediately after swap");
  assert.equal(fs.readFileSync(path.join(modelDir, "tokens.txt"), "utf8"), "new-onnx");
  assert.equal(
    catalog.readInstalledOnnxSha256(
      modelDir,
      catalog.DESKTOP_ONNX_MODEL_UPGRADES[ribbonId].manifestArtifact
    ),
    catalog.DESKTOP_ONNX_MODEL_UPGRADES[ribbonId].sha256
  );
});

test("background upgrade defers on POLICY_UNRESOLVABLE and resumes once policy settles", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const realSpec = catalog.getCoreMlModelSpec(ribbonId);
  const fakeZip = Buffer.from("policy-resumed-coreml-zip");
  const fakeSha = createHash("sha256").update(fakeZip).digest("hex");

  const { manager, root, patchedCatalog } = loadUpgradeHarness(t, {
    appleSilicon: true,
    downloadFileImpl: async (_url, destPath) => {
      fs.writeFileSync(destPath, fakeZip);
      return destPath;
    },
    execFileImpl: (_cmd, args, _options, callback) => {
      const destRoot = path.join(args[3], realSpec.archiveRoot);
      fs.mkdirSync(destRoot, { recursive: true });
      for (const entry of realSpec.requiredEntries) {
        if (entry.endsWith(".json")) {
          fs.writeFileSync(path.join(destRoot, entry), '{"version":"policy-upgraded"}');
        } else {
          fs.mkdirSync(path.join(destRoot, entry), { recursive: true });
          fs.writeFileSync(path.join(destRoot, entry, "weight.bin"), "new");
        }
      }
      queueMicrotask(() => callback(null));
      return new EventEmitter();
    },
  });

  const originalSpec = patchedCatalog.COREML_MODEL_CATALOG[ribbonId];
  patchedCatalog.COREML_MODEL_CATALOG[ribbonId] = {
    ...originalSpec,
    sha256: fakeSha,
    expectedSizeBytes: fakeZip.length,
  };
  t.after(() => {
    patchedCatalog.COREML_MODEL_CATALOG[ribbonId] = originalSpec;
    clearTimeout(manager.serverManager.coreMlReloadTimer);
  });

  const modelDir = path.join(root, ribbonId);
  seedCoreMlInstall(modelDir, realSpec.requiredEntries, null);
  manager.serverManager.coreMlServer.isAvailable = () => true;
  manager.serverManager.coreMlServer.start = async () => true;

  const { createLocalModelPolicyGate } = require("../../src/helpers/localModelPolicyGate");
  let resolvePolicy;
  const policyPromise = new Promise((resolve) => {
    resolvePolicy = resolve;
  });
  const gate = createLocalModelPolicyGate({
    getIdentity: () => 1,
    getAppVersion: () => "1.12.6",
    getPolicy: () => policyPromise,
  });
  manager.localModelPolicy = gate;
  manager.serverManager.localModelPolicy = gate;
  manager.serverManager.coreMlServer.localModelPolicy = gate;

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"old"}',
    "upgrade waits while policy verdict is unresolvable"
  );

  resolvePolicy({ success: true, managed: false });
  await gate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  await manager.backgroundUpgradeProcess?.promise;

  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"policy-upgraded"}',
    "upgrade runs automatically once policy verdict settles"
  );
  assert.equal(catalog.readInstalledCoreMlSha256(ribbonId, modelDir), fakeSha);
});

test("fresh ONNX install on Windows/Linux downloads 508 MB Clean Mode hybrid archive and saves provenance", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const upgradeSpec = catalog.DESKTOP_ONNX_MODEL_UPGRADES[ribbonId];
  const onnxFiles = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"];
  const downloadedUrls = [];
  const ribbonManifest = {
    model_id: "OpenWhispr/ribbon-1",
    artifacts: {
      onnx: {
        [upgradeSpec.manifestArtifact]: {
          archive: path.posix.basename(new URL(upgradeSpec.downloadUrl).pathname),
          extract_dir: upgradeSpec.extractDir,
          archive_bytes: upgradeSpec.expectedSizeBytes,
          archive_sha256: upgradeSpec.sha256,
        },
      },
    },
  };

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: false,
    downloadFileImpl: async (url, destPath) => {
      downloadedUrls.push(url);
      fs.writeFileSync(destPath, "clean-hybrid-onnx-archive");
      return destPath;
    },
    fetchImpl: async () => Response.json(ribbonManifest),
  });

  manager._runTarExtract = async (_archive, dest) => {
    const sub = path.join(dest, upgradeSpec.extractDir);
    fs.mkdirSync(sub, { recursive: true });
    for (const file of onnxFiles) {
      fs.writeFileSync(path.join(sub, file), "clean-hybrid-onnx");
    }
  };
  manager.serverManager.wsServer.isAvailable = () => true;
  manager.serverManager.wsServer.start = async () => {};

  let manifestTask;
  const realSaveManifest = manager._saveModelManifest.bind(manager);
  manager._saveModelManifest = (...args) => {
    manifestTask = realSaveManifest(...args);
    return manifestTask;
  };

  const result = await manager.downloadParakeetModel(ribbonId);
  await manifestTask;

  assert.equal(result.success, true);
  assert.deepEqual(downloadedUrls, [upgradeSpec.downloadUrl]);
  const modelDir = path.join(root, ribbonId);
  assert.equal(
    catalog.readInstalledOnnxSha256(modelDir, upgradeSpec.manifestArtifact),
    upgradeSpec.sha256
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(modelDir, "download-manifest.json"), "utf8")),
    ribbonManifest
  );
});
