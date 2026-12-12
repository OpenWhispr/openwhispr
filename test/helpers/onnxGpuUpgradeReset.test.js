const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parse: parseDotenv } = require("dotenv");

let userDataDir = null;
let appVersion = "1.12.6";

require.cache[require.resolve("electron")] = {
  exports: { app: { getPath: () => userDataDir, getVersion: () => appVersion } },
};

const secretCryptoPath = require.resolve("../../src/helpers/secretCrypto.js");
require.cache[secretCryptoPath] = {
  id: secretCryptoPath,
  filename: secretCryptoPath,
  loaded: true,
  exports: { isAvailable: () => false },
};

const { resetOnnxGpuFailureOnUpgrade } = require("../../src/helpers/onnxGpuUpgradeReset.js");

const CUDA_REASON = "CUDA error: out of memory allocating 4096MB";
const DML_REASON = "DmlExecutionProvider failed: DXGI_ERROR_DEVICE_REMOVED (0x887A0005)";
const FAILURE_KEYS = [
  "ONNX_GPU_FAILED",
  "ONNX_GPU_FAILED_REASON_CUDA",
  "ONNX_GPU_FAILED_REASON_DML",
];

function makeEnvManager() {
  const manager = { removals: [] };
  manager.removeKeyFromEnvFile = async (key) => {
    manager.removals.push(key);
  };
  return manager;
}

function clearFailureKeys() {
  for (const key of FAILURE_KEYS) delete process.env[key];
}

test.beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "onnx-gpu-upgrade-reset-"));
  appVersion = "1.12.6";
  clearFailureKeys();
});

test.afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  clearFailureKeys();
});

async function withRealEnvironmentManager(run) {
  const dotenvPath = require.resolve("dotenv");
  const originalDotenv = require.cache[dotenvPath];
  require.cache[dotenvPath] = {
    id: dotenvPath,
    filename: dotenvPath,
    loaded: true,
    exports: { config: () => ({ parsed: {} }) },
  };
  const originalResourcesPath = process.resourcesPath;
  process.resourcesPath = userDataDir;
  try {
    const EnvironmentManager = require("../../src/helpers/environment.js");
    await run(new EnvironmentManager(), path.join(userDataDir, ".env"));
  } finally {
    if (originalDotenv) require.cache[dotenvPath] = originalDotenv;
    else delete require.cache[dotenvPath];
    process.resourcesPath = originalResourcesPath;
  }
}

test("clears remembered ONNX GPU failure and reasons once per app version upgrade", () => {
  process.env.ONNX_GPU_FAILED = "cuda,dml";
  process.env.ONNX_GPU_FAILED_REASON_CUDA = CUDA_REASON;
  process.env.ONNX_GPU_FAILED_REASON_DML = DML_REASON;
  const envManager = makeEnvManager();

  assert.equal(resetOnnxGpuFailureOnUpgrade(envManager), true);
  for (const key of FAILURE_KEYS) assert.equal(process.env[key], undefined, key);
  assert.deepEqual(envManager.removals, FAILURE_KEYS);

  // Failure on the same version sticks across relaunches
  process.env.ONNX_GPU_FAILED = "cuda";
  assert.equal(resetOnnxGpuFailureOnUpgrade(envManager), false);
  assert.equal(process.env.ONNX_GPU_FAILED, "cuda");
  assert.equal(envManager.removals.length, 3);

  // Next upgrade gives the GPU a fresh attempt
  appVersion = "1.12.7";
  assert.equal(resetOnnxGpuFailureOnUpgrade(envManager), true);
  assert.equal(process.env.ONNX_GPU_FAILED, undefined);
  assert.equal(envManager.removals.length, 4);
});

test("ONNX GPU keys persist across full .env rewrites via EnvironmentManager", async () => {
  await withRealEnvironmentManager(async (envManager, envPath) => {
    process.env.ONNX_GPU_FAILED = "cuda";
    process.env.ONNX_GPU_FAILED_REASON_CUDA = CUDA_REASON;
    process.env.ONNX_DML_ENABLED = "true";

    await envManager.saveAllKeysToEnvFile();

    const saved = parseDotenv(fs.readFileSync(envPath, "utf8"));
    assert.equal(saved.ONNX_GPU_FAILED, "cuda");
    assert.equal(saved.ONNX_GPU_FAILED_REASON_CUDA, CUDA_REASON);
    assert.equal(saved.ONNX_DML_ENABLED, "true");
    delete process.env.ONNX_DML_ENABLED;
  });
});
