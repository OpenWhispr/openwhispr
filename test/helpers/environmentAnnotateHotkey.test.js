const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The annotate hotkey is opt-in: it persists to userData/.env like the other
// slots, and clearing it removes it.
function loadEnvironmentManager(t, userDataDirectory) {
  const environmentPath = require.resolve("../../src/helpers/environment");
  const originalEnvironmentModule = require.cache[environmentPath];
  const originalLoad = Module._load;
  delete require.cache[environmentPath];

  Module._load = function loadWithTestDependencies(request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => userDataDirectory,
          getAppPath: () => userDataDirectory,
          isReady: () => false,
        },
        safeStorage: { isEncryptionAvailable: () => false },
      };
    }
    if (request === "./secretCrypto") return { isAvailable: () => false };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(environmentPath);
  } finally {
    Module._load = originalLoad;
    t.after(() => {
      if (originalEnvironmentModule) require.cache[environmentPath] = originalEnvironmentModule;
      else delete require.cache[environmentPath];
    });
  }
}

function installDotenvStub(t) {
  const dotenvPath = require.resolve("dotenv");
  const originalDotenv = require.cache[dotenvPath];
  require.cache[dotenvPath] = {
    id: dotenvPath,
    filename: dotenvPath,
    loaded: true,
    exports: { config: () => ({ parsed: {} }) },
  };
  t.after(() => {
    if (originalDotenv) require.cache[dotenvPath] = originalDotenv;
    else delete require.cache[dotenvPath];
  });
}

test("ANNOTATE_KEY is empty by default, persists to .env and clears", async (t) => {
  const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-annotate-hotkey-"));
  const hadKey = Object.hasOwn(process.env, "ANNOTATE_KEY");
  const previousKey = process.env.ANNOTATE_KEY;
  const originalResourcesPath = process.resourcesPath;
  process.resourcesPath = userDataDirectory;
  delete process.env.ANNOTATE_KEY;
  t.after(() => {
    if (hadKey) process.env.ANNOTATE_KEY = previousKey;
    else delete process.env.ANNOTATE_KEY;
    process.resourcesPath = originalResourcesPath;
    fs.rmSync(userDataDirectory, { recursive: true, force: true });
  });

  installDotenvStub(t);
  const EnvironmentManager = loadEnvironmentManager(t, userDataDirectory);
  const environmentManager = new EnvironmentManager();
  const saveAllKeysToEnvFile = environmentManager.saveAllKeysToEnvFile.bind(environmentManager);
  let persistence;
  environmentManager.saveAllKeysToEnvFile = () => {
    persistence = saveAllKeysToEnvFile();
    return persistence;
  };
  const persistedEnvPath = path.join(userDataDirectory, ".env");

  assert.equal(environmentManager.getAnnotateKey(), "");

  assert.deepEqual(environmentManager.saveAnnotateKey("Control+Shift+A"), { success: true });
  assert.equal(environmentManager.getAnnotateKey(), "Control+Shift+A");
  await persistence;
  assert.match(fs.readFileSync(persistedEnvPath, "utf8"), /^ANNOTATE_KEY=Control\+Shift\+A$/m);

  environmentManager.saveAnnotateKey("");
  assert.equal(environmentManager.getAnnotateKey(), "");
  assert.equal(process.env.ANNOTATE_KEY, undefined);
  await persistence;
  assert.doesNotMatch(fs.readFileSync(persistedEnvPath, "utf8"), /^ANNOTATE_KEY=/m);
});
