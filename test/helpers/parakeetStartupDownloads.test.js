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

async function settleStartup(manager) {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("startup pre-warms an installed CoreML model and downloads nothing", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const realSpec = catalog.getCoreMlModelSpec(ribbonId);
  const downloads = [];
  const fetches = [];

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: true,
    downloadFileImpl: async (url) => {
      downloads.push(url);
      throw new Error("no network in this test");
    },
    fetchImpl: async (url) => {
      fetches.push(String(url));
      return new Response("offline", { status: 503 });
    },
  });

  const modelDir = path.join(root, ribbonId);
  seedCoreMlInstall(modelDir, realSpec.requiredEntries, null);
  assert.notEqual(catalog.readInstalledCoreMlSha256(ribbonId, modelDir), realSpec.sha256);

  let starts = 0;
  manager.serverManager.coreMlServer.isAvailable = () => true;
  manager.serverManager.coreMlServer.start = async () => {
    starts++;
    return true;
  };

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  await settleStartup(manager);

  assert.equal(starts, 1, "the installed model is pre-warmed");
  assert.deepEqual(downloads, []);
  assert.deepEqual(fetches, []);
  assert.equal(
    fs.readFileSync(path.join(catalog.getCoreMlModelDir(modelDir), "parakeet_vocab.json"), "utf8"),
    '{"version":"old"}'
  );
});

test("startup leaves an ONNX install from an older archive alone", async (t) => {
  const ribbonId = "openwhispr-ribbon-1";
  const upgradeSpec = catalog.DESKTOP_ONNX_MODEL_UPGRADES[ribbonId];
  const downloads = [];
  const fetches = [];

  const { manager, root } = loadUpgradeHarness(t, {
    appleSilicon: false,
    downloadFileImpl: async (url) => {
      downloads.push(url);
      throw new Error("no network in this test");
    },
    fetchImpl: async (url) => {
      fetches.push(String(url));
      return new Response("offline", { status: 503 });
    },
  });

  const modelDir = path.join(root, ribbonId);
  fs.mkdirSync(modelDir, { recursive: true });
  for (const file of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
    fs.writeFileSync(path.join(modelDir, file), "older-onnx");
  }
  fs.writeFileSync(
    path.join(modelDir, catalog.INSTALL_RECEIPT_FILE),
    JSON.stringify({ sha256: "0".repeat(64) }) + "\n"
  );
  assert.notEqual(
    catalog.readInstalledOnnxSha256(modelDir, upgradeSpec.manifestArtifact),
    upgradeSpec.sha256
  );
  manager.serverManager.wsServer.isAvailable = () => true;
  manager.serverManager.wsServer.start = async () => {};

  await manager.initializeAtStartup({
    localTranscriptionProvider: "nvidia",
    parakeetModel: ribbonId,
  });
  await settleStartup(manager);

  assert.deepEqual(downloads, []);
  assert.deepEqual(fetches, []);
  assert.equal(fs.readFileSync(path.join(modelDir, "encoder.int8.onnx"), "utf8"), "older-onnx");
});

test("fresh ONNX install without CoreML downloads the Clean Mode hybrid archive and saves provenance", async (t) => {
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
