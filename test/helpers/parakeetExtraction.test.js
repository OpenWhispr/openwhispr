const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { dirLinkType } = require("./harness/symlinks");

// System tar follows a link it finds on disk, so an extraction must never start
// from what an earlier attempt left in the extract directory.

const MODEL = "parakeet-tdt-110m-en";
const MODEL_FILES = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"];

function loadParakeetManager(warnings = []) {
  const file = path.resolve(__dirname, "../../src/helpers/parakeet.js");
  const realRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(file, "utf8"),
    {
      require(name) {
        if (name === "./downloadUtils") return {};
        if (name === "./parakeetServer") return class {};
        if (name === "./debugLogger") {
          return {
            debug() {},
            info() {},
            warn(message, meta) {
              warnings.push({ message, meta });
            },
          };
        }
        if (name === "./modelDirUtils" || name === "./parakeetCapability") return {};
        return realRequire(name);
      },
      module,
      process,
      Buffer,
      console,
    },
    { filename: file }
  );
  return module.exports;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parakeet-extract-"));
  t.after(() => {
    // Leftovers below are read-only on purpose.
    for (const dir of [root, ...walkDirs(root)]) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const modelsDir = path.join(root, "models");
  const outside = path.join(root, "home");
  fs.mkdirSync(modelsDir);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, ".bashrc"), "the user's own");
  const archivePath = path.join(modelsDir, `${MODEL}.tar.bz2`);
  fs.writeFileSync(
    archivePath,
    Buffer.from(require("../fixtures/model-archives.json").valid, "base64")
  );

  const warnings = [];
  const ParakeetManager = loadParakeetManager(warnings);
  const manager = new ParakeetManager();
  manager.getModelsDir = () => modelsDir;
  return { manager, modelsDir, outside, archivePath, warnings };
}

function walkDirs(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const full = path.join(dir, entry.name);
      out.push(full, ...walkDirs(full));
    }
  }
  return out;
}

// What a failed attempt can leave: a link out of the folder inside a read-only directory.
function plantLeftover(modelsDir, outside) {
  const leftover = path.join(modelsDir, `temp-extract-${MODEL}`);
  const keep = path.join(leftover, "keep");
  fs.mkdirSync(keep, { recursive: true });
  fs.symlinkSync(outside, path.join(keep, "home"), dirLinkType);
  fs.chmodSync(keep, 0o555);
  return leftover;
}

function writeModel(extractDir) {
  const modelDir = path.join(extractDir, "root");
  fs.mkdirSync(modelDir);
  for (const name of MODEL_FILES) fs.writeFileSync(path.join(modelDir, name), name);
}

test("extraction starts from an empty directory, whatever an earlier attempt left", async (t) => {
  const { manager, modelsDir, outside, archivePath } = setup(t);
  plantLeftover(modelsDir, outside);

  const seen = [];
  manager._runSystemTar = async (_archivePath, extractDir) => {
    seen.push(fs.readdirSync(extractDir));
    writeModel(extractDir);
  };

  // No sha256, like every catalog Parakeet entry today.
  await manager._extractModel(archivePath, MODEL, { extractDir: "root" });

  assert.deepEqual(seen, [[]]);
  assert.deepEqual(fs.readdirSync(outside), [".bashrc"]);
  assert.equal(fs.readFileSync(path.join(outside, ".bashrc"), "utf8"), "the user's own");
  assert.deepEqual(fs.readdirSync(path.join(modelsDir, MODEL)).sort(), [...MODEL_FILES].sort());
  assert.equal(fs.existsSync(path.join(modelsDir, `temp-extract-${MODEL}`)), false);
});

test("a failed attempt's read-only leftovers are removed before the retry", async (t) => {
  const { manager, modelsDir, outside, archivePath } = setup(t);
  const extractDir = path.join(modelsDir, `temp-extract-${MODEL}`);

  let attempts = 0;
  const seen = [];
  manager._runSystemTar = async (_archivePath, dir) => {
    attempts++;
    seen.push(fs.readdirSync(dir));
    if (attempts === 1) {
      plantLeftover(modelsDir, outside);
      throw new Error("tar: keep/home/.bashrc: Cannot open: Not a directory");
    }
    writeModel(dir);
  };
  // The JavaScript fallback fails as well, so the first attempt fails.
  manager._runTarExtract = async function (archive, dir) {
    try {
      await this._runSystemTar(archive, dir);
    } catch (error) {
      if (attempts === 1) throw error;
    }
  };

  await assert.rejects(manager._extractModel(archivePath, MODEL, { extractDir: "root" }));
  assert.equal(fs.existsSync(extractDir), false, "the read-only leftover was removed");

  await manager._extractModel(archivePath, MODEL, { extractDir: "root" });
  assert.deepEqual(seen, [[], []]);
  assert.deepEqual(fs.readdirSync(outside), [".bashrc"]);
});

test(
  "a leftover that can't be removed fails the extraction instead of unpacking over it",
  {
    skip:
      process.platform === "win32"
        ? "a read-only directory doesn't stop deletes on Windows"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  async (t) => {
    const { manager, modelsDir, outside, archivePath } = setup(t);
    plantLeftover(modelsDir, outside);
    fs.chmodSync(modelsDir, 0o555);

    let ran = false;
    manager._runSystemTar = async () => {
      ran = true;
    };

    await assert.rejects(manager._extractModel(archivePath, MODEL, { extractDir: "root" }));
    assert.equal(ran, false);
  }
);

test("the JavaScript fallback starts from an empty directory, not from what tar left", async (t) => {
  const { manager, modelsDir, outside, archivePath } = setup(t);
  const extractDir = path.join(modelsDir, "extract");
  fs.mkdirSync(extractDir);
  manager._runSystemTar = async (_archivePath, dir) => {
    fs.writeFileSync(path.join(dir, "partial.bin"), "from tar");
    fs.symlinkSync(outside, path.join(dir, "root"), dirLinkType);
    throw new Error("tar failed part way");
  };

  await manager._runTarExtract(archivePath, extractDir);

  assert.deepEqual(fs.readdirSync(extractDir), ["root"]);
  assert.ok(fs.lstatSync(path.join(extractDir, "root")).isDirectory());
  assert.equal(fs.statSync(path.join(extractDir, "root/encoder.onnx")).size, 5);
  assert.deepEqual(fs.readdirSync(outside), [".bashrc"]);
});

test("a locked emptied extract directory warns instead of failing an installed model", async (t) => {
  const { manager, modelsDir, archivePath, warnings } = setup(t);
  const extractDir = path.join(modelsDir, `temp-extract-${MODEL}`);
  const realRm = fs.promises.rm.bind(fs.promises);
  let extracted = false;

  manager._runSystemTar = async (_archivePath, dir) => {
    writeModel(dir);
    extracted = true;
  };
  t.mock.method(fs.promises, "rm", async (target, options) => {
    if (extracted && target === extractDir) {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return realRm(target, options);
  });

  await manager._extractModel(archivePath, MODEL, { extractDir: "root" });

  assert.deepEqual(fs.readdirSync(path.join(modelsDir, MODEL)).sort(), [...MODEL_FILES].sort());
  assert.ok(
    warnings.some(
      (entry) =>
        entry.message === "Could not remove parakeet extract directory" &&
        entry.meta?.extractDir === extractDir
    )
  );
});
