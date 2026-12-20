const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("node:module");
const { describe, it, beforeEach, afterEach } = require("node:test");

describe("modelDirUtils cache policy (#1279, #1399)", () => {
  const originalEnv = { ...process.env };
  const originalLoad = Module._load;
  let tempRoot;
  let mockedHome;

  function loadFresh(homeDir) {
    mockedHome = homeDir;
    Module._load = function loadWithElectronStub(request, parent, isMain) {
      if (request === "electron") {
        return {
          app: {
            getPath: (name) => (name === "home" ? mockedHome : tempRoot),
            isReady: () => true,
          },
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const resolved = require.resolve("../../src/helpers/modelDirUtils");
    delete require.cache[resolved];
    return require("../../src/helpers/modelDirUtils");
  }

  function createRedirectedFixture() {
    const home = path.join(tempRoot, "Users", "stan");
    const legacyRoot = path.join(home, ".cache", "localwhispr");
    const redirectedRoot = path.join(tempRoot, "custom-cache");
    process.env.LOCALWHISPR_CACHE_ROOT = redirectedRoot;
    return { home, legacyRoot, redirectedRoot };
  }

  function writeModel(directory, name, contents) {
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, contents);
    return filePath;
  }

  function withFsOverrides(overrides, callback) {
    const originals = Object.fromEntries(
      Object.keys(overrides).map((method) => [method, fs[method]])
    );
    Object.assign(fs, overrides);
    try {
      return callback();
    } finally {
      Object.assign(fs, originals);
    }
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-cache-test-"));
    process.env = { ...originalEnv };
    delete process.env.LOCALWHISPR_CACHE_ROOT;
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("pathHasProblematicChars flags non-ASCII and spaces", () => {
    const { pathHasProblematicChars } = loadFresh(path.join(tempRoot, "ascii-user"));
    assert.strictEqual(pathHasProblematicChars("/Users/Anton/.cache/localwhispr"), false);
    assert.strictEqual(pathHasProblematicChars("/Users/Антон/.cache/localwhispr"), true);
    assert.strictEqual(pathHasProblematicChars("/Users/詩涵/.cache/localwhispr"), true);
    assert.strictEqual(pathHasProblematicChars("/Users/Stan Shih/.cache/localwhispr"), true);
  });

  it("preserves the macOS home-cache default", () => {
    const home = path.join(tempRoot, "Users", "stan");

    const { getCacheRoot } = loadFresh(home);

    assert.strictEqual(getCacheRoot(), path.join(home, ".cache", "localwhispr"));
  });

  it("honors LOCALWHISPR_CACHE_ROOT on macOS", () => {
    const home = path.join(tempRoot, "Users", "stan");
    const override = path.join(tempRoot, "custom-cache");
    process.env.LOCALWHISPR_CACHE_ROOT = override;

    const { getCacheRoot } = loadFresh(home);

    assert.strictEqual(getCacheRoot(), override);
  });

  it("keeps all model consumers on the selected cache root", () => {
    const home = path.join(tempRoot, "Users", "stan");
    const override = path.join(tempRoot, "custom-cache");
    process.env.LOCALWHISPR_CACHE_ROOT = override;

    const { getCacheRoot, getModelsDirForService } = loadFresh(home);

    assert.strictEqual(getCacheRoot(), override);
    assert.strictEqual(getModelsDirForService("whisper"), path.join(override, "whisper-models"));
    assert.strictEqual(getModelsDirForService("parakeet"), path.join(override, "parakeet-models"));
    assert.strictEqual(
      getModelsDirForService("diarization"),
      path.join(override, "diarization-models")
    );
    assert.strictEqual(path.join(getCacheRoot(), "models"), path.join(override, "models"));
  });

  it("migrates legacy model dirs into the override root and leaves home-based dirs alone", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    fs.mkdirSync(path.join(legacyRoot, "whisper-models"), { recursive: true });
    fs.writeFileSync(path.join(legacyRoot, "whisper-models", "ggml-base.bin"), "model");
    fs.mkdirSync(path.join(legacyRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(legacyRoot, "models", "qwen.gguf"), "llm");
    fs.mkdirSync(path.join(legacyRoot, "qdrant-data"), { recursive: true });
    fs.mkdirSync(path.join(legacyRoot, "embedding-models"), { recursive: true });

    const { getCacheRoot } = loadFresh(home);
    const root = getCacheRoot();

    assert.strictEqual(root, redirectedRoot);
    assert.strictEqual(
      fs.readFileSync(path.join(root, "whisper-models", "ggml-base.bin"), "utf8"),
      "model"
    );
    assert.strictEqual(fs.readFileSync(path.join(root, "models", "qwen.gguf"), "utf8"), "llm");
    assert.ok(!fs.existsSync(path.join(legacyRoot, "whisper-models")));
    assert.ok(!fs.existsSync(path.join(legacyRoot, "models")));
    // qdrantManager and localEmbeddings read these from the home cache directly.
    assert.ok(fs.existsSync(path.join(legacyRoot, "qdrant-data")));
    assert.ok(fs.existsSync(path.join(legacyRoot, "embedding-models")));
  });

  it("migrates legacy model dirs when LOCALWHISPR_CACHE_ROOT moves the cache", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    writeModel(path.join(legacyRoot, "whisper-models"), "ggml-base.bin", "model");

    const { getCacheRoot } = loadFresh(home);

    assert.strictEqual(getCacheRoot(), redirectedRoot);
    assert.strictEqual(
      fs.readFileSync(path.join(redirectedRoot, "whisper-models", "ggml-base.bin"), "utf8"),
      "model"
    );
    assert.ok(!fs.existsSync(path.join(legacyRoot, "whisper-models")));
  });

  it("stages cross-volume migrations before removing the legacy model directory", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    const legacyModels = path.join(legacyRoot, "whisper-models");
    const redirectedModels = path.join(redirectedRoot, "whisper-models");
    writeModel(legacyModels, "ggml-base.bin", "model");

    const { getCacheRoot } = loadFresh(home);
    const originalRenameSync = fs.renameSync;
    const root = withFsOverrides(
      {
        renameSync: (from, to) => {
          if (from === legacyModels && to === redirectedModels) {
            const error = new Error("cross-volume move");
            error.code = "EXDEV";
            throw error;
          }
          return originalRenameSync(from, to);
        },
      },
      () => getCacheRoot()
    );

    assert.strictEqual(root, redirectedRoot);
    assert.ok(fs.existsSync(path.join(redirectedModels, "ggml-base.bin")));
    assert.ok(!fs.existsSync(legacyModels));
    assert.ok(!fs.existsSync(`${redirectedModels}.migrating`));
  });

  it("keeps the legacy cache discoverable after a migration failure and retries later", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    const legacyModels = path.join(legacyRoot, "whisper-models");
    const redirectedModels = path.join(redirectedRoot, "whisper-models");
    writeModel(legacyModels, "ggml-base.bin", "model");

    const { getCacheRoot } = loadFresh(home);
    const originalRenameSync = fs.renameSync;
    const originalCpSync = fs.cpSync;
    const firstResolution = withFsOverrides(
      {
        renameSync: (from, to) => {
          if (from === legacyModels && to === redirectedModels) {
            const error = new Error("cross-volume move blocked");
            error.code = "EXDEV";
            throw error;
          }
          return originalRenameSync(from, to);
        },
        cpSync: (from, to, options) => {
          if (from === legacyModels) throw new Error("copy blocked");
          return originalCpSync(from, to, options);
        },
      },
      () => getCacheRoot()
    );

    assert.strictEqual(firstResolution, legacyRoot);
    assert.ok(fs.existsSync(path.join(legacyModels, "ggml-base.bin")));
    assert.ok(!fs.existsSync(`${redirectedModels}.migrating`));

    assert.strictEqual(getCacheRoot(), redirectedRoot);
    assert.ok(fs.existsSync(path.join(redirectedModels, "ggml-base.bin")));
    assert.ok(!fs.existsSync(legacyModels));
  });

  it("rolls back earlier moves when staging cleanup fails", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    const legacyWhisper = path.join(legacyRoot, "whisper-models");
    const legacyParakeet = path.join(legacyRoot, "parakeet-models");
    const redirectedWhisper = path.join(redirectedRoot, "whisper-models");
    const redirectedParakeet = path.join(redirectedRoot, "parakeet-models");
    const parakeetStaging = `${redirectedParakeet}.migrating`;
    writeModel(legacyWhisper, "ggml-base.bin", "whisper");
    writeModel(legacyParakeet, "model.int8.onnx", "parakeet");

    const { getCacheRoot } = loadFresh(home);
    const originalRenameSync = fs.renameSync;
    const originalRmSync = fs.rmSync;
    const root = withFsOverrides(
      {
        renameSync: (from, to) => {
          if (from === legacyParakeet && to === redirectedParakeet) {
            const error = new Error("cross-volume move");
            error.code = "EXDEV";
            throw error;
          }
          return originalRenameSync(from, to);
        },
        rmSync: (target, options) => {
          if (target === parakeetStaging) throw new Error("staging cleanup blocked");
          return originalRmSync(target, options);
        },
      },
      () => getCacheRoot()
    );

    assert.strictEqual(root, legacyRoot);
    assert.ok(fs.existsSync(path.join(legacyWhisper, "ggml-base.bin")));
    assert.ok(fs.existsSync(path.join(legacyParakeet, "model.int8.onnx")));
    assert.ok(!fs.existsSync(redirectedWhisper));
    assert.ok(!fs.existsSync(redirectedParakeet));
  });

  it("restores files removed by a partial cross-volume source cleanup", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    const legacyModels = path.join(legacyRoot, "whisper-models");
    const redirectedModels = path.join(redirectedRoot, "whisper-models");
    const firstModel = writeModel(legacyModels, "ggml-base.bin", "base");
    const secondModel = writeModel(legacyModels, "ggml-small.bin", "small");

    const { getCacheRoot } = loadFresh(home);
    const originalRenameSync = fs.renameSync;
    const originalRmSync = fs.rmSync;
    const root = withFsOverrides(
      {
        renameSync: (from, to) => {
          if (from === legacyModels && to === redirectedModels) {
            const error = new Error("cross-volume move");
            error.code = "EXDEV";
            throw error;
          }
          return originalRenameSync(from, to);
        },
        rmSync: (target, options) => {
          if (target === legacyModels) {
            fs.unlinkSync(firstModel);
            throw new Error("source cleanup interrupted");
          }
          return originalRmSync(target, options);
        },
      },
      () => getCacheRoot()
    );

    assert.strictEqual(root, legacyRoot);
    assert.strictEqual(fs.readFileSync(firstModel, "utf8"), "base");
    assert.strictEqual(fs.readFileSync(secondModel, "utf8"), "small");
    assert.ok(!fs.existsSync(redirectedModels));
  });

  it("never overwrites models already present at the override root", () => {
    const { home, legacyRoot, redirectedRoot } = createRedirectedFixture();
    const legacyDir = path.join(legacyRoot, "whisper-models");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "ggml-base.bin"), "old");

    const newDir = path.join(redirectedRoot, "whisper-models");
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, "ggml-base.bin"), "new");

    const { getCacheRoot } = loadFresh(home);
    getCacheRoot();

    assert.strictEqual(fs.readFileSync(path.join(newDir, "ggml-base.bin"), "utf8"), "new");
    assert.strictEqual(fs.readFileSync(path.join(legacyDir, "ggml-base.bin"), "utf8"), "old");
  });
});
