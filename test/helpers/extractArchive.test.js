const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const Module = require("node:module");
const cp = require("child_process");
const { TIMEOUTS } = require("../../src/utils/process");

// Minimal valid zip: single file "test-file.txt" containing "hello from test\n"
const ZIP_FIXTURE_B64 =
  "UEsDBAoAAAAAAEwFr1xBZFoiEAAAABAAAAANABwAdGVzdC1maWxlLnR4dFVUCQADz08G" +
  "as9PBmp1eAsAAQToAwAABOgDAABoZWxsbyBmcm9tIHRlc3QKUEsBAh4DCgAAAAAATAWv" +
  "XEFkWiIQAAAAEAAAAA0AGAAAAAAAAQAAAKSBAAAAAHRlc3QtZmlsZS50eHRVVAUAA89P" +
  "Bmp1eAsAAQToAwAABOgDAABQSwUGAAAAAAEAAQBTAAAAVwAAAAAA";

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "extractArchive-test-"));
}

function writeZip(dir, name, buf) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return p;
}

const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
const originalLoad = Module._load;

function freshRequire({ runSystemTar } = {}) {
  delete require.cache[downloadUtilsPath];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return { net: {}, app: { isPackaged: false, isReady: () => false } };
    }
    if (request === "./systemTar" && runSystemTar) return { runSystemTar };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require("../../src/helpers/downloadUtils.js");
  } finally {
    Module._load = originalLoad;
  }
}

async function withModuleMock(requestToMock, mock, callback) {
  Module._load = function loadWithMock(request, parent, isMain) {
    if (request === requestToMock) return mock;
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return await callback();
  } finally {
    Module._load = originalLoad;
  }
}

test("extractArchive extracts a zip file on Linux", async () => {
  const tmp = makeTmpDir();
  try {
    const zipPath = writeZip(tmp, "test.zip", Buffer.from(ZIP_FIXTURE_B64, "base64"));
    const dest = path.join(tmp, "out");
    fs.mkdirSync(dest);

    const { extractArchive } = freshRequire();
    await extractArchive(zipPath, dest);

    const content = fs.readFileSync(path.join(dest, "test-file.txt"), "utf8");
    assert.equal(content.trim(), "hello from test");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractArchive falls back to unzipper when system unzip is unavailable", async () => {
  const origExecFile = cp.execFile;
  cp.execFile = function (cmd, _args, cb) {
    if (cmd === "unzip") {
      const err = new Error("spawn unzip ENOENT");
      err.code = "ENOENT";
      return cb(err);
    }
    return origExecFile.apply(this, arguments);
  };

  const tmp = makeTmpDir();
  try {
    const zipPath = writeZip(tmp, "test.zip", Buffer.from(ZIP_FIXTURE_B64, "base64"));
    const dest = path.join(tmp, "out");
    fs.mkdirSync(dest);

    const { extractArchive } = freshRequire();
    await extractArchive(zipPath, dest);

    const content = fs.readFileSync(path.join(dest, "test-file.txt"), "utf8");
    assert.equal(content.trim(), "hello from test");
  } finally {
    cp.execFile = origExecFile;
    freshRequire();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractArchive rejects on corrupt zip when both extraction methods fail", async () => {
  const origExecFile = cp.execFile;
  cp.execFile = function (cmd, _args, cb) {
    if (cmd === "unzip") {
      return cb(new Error("spawn unzip ENOENT"));
    }
    return origExecFile.apply(this, arguments);
  };

  const tmp = makeTmpDir();
  try {
    const zipPath = writeZip(tmp, "corrupt.zip", Buffer.from("not a zip file"));
    const dest = path.join(tmp, "out");
    fs.mkdirSync(dest);

    const { extractArchive } = freshRequire();
    await assert.rejects(() => extractArchive(zipPath, dest), {
      message: /[Zz]ip extraction failed/,
    });
  } finally {
    cp.execFile = origExecFile;
    freshRequire();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractArchive falls back to JS tar when system tar rejects a tar.gz archive", async () => {
  const tarCalls = [];
  const systemTarCalls = [];
  const archivePath = "/cache/model.tar.gz";
  const destDir = "/cache/extract";
  const { extractArchive } = freshRequire({
    runSystemTar: async (...args) => {
      systemTarCalls.push(args);
      throw new Error("tar extraction timed out");
    },
  });

  try {
    await withModuleMock("tar", { x: async (options) => tarCalls.push(options) }, () =>
      extractArchive(archivePath, destDir)
    );
    assert.deepEqual(systemTarCalls, [[archivePath, destDir]]);
    assert.deepEqual(tarCalls, [{ file: archivePath, cwd: destDir }]);
  } finally {
    delete require.cache[downloadUtilsPath];
  }
});

test("extractArchive falls back to PowerShell when Windows tar rejects a zip archive", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalExecFile = cp.execFile;
  const execCalls = [];
  const systemTarCalls = [];

  Object.defineProperty(process, "platform", { value: "win32" });
  cp.execFile = (command, args, options, callback) => {
    execCalls.push({ command, args, options });
    callback(null);
  };

  const archivePath = "C:\\cache\\binary.zip";
  const destDir = "C:\\cache\\extract";
  const { extractArchive } = freshRequire({
    runSystemTar: async (...args) => {
      systemTarCalls.push(args);
      throw new Error("tar extraction timed out");
    },
  });

  try {
    await extractArchive(archivePath, destDir);
    assert.deepEqual(systemTarCalls, [[archivePath, destDir]]);
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].command, "powershell");
    assert.deepEqual(execCalls[0].args, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Expand-Archive -Force -LiteralPath 'C:\\cache\\binary.zip' -DestinationPath 'C:\\cache\\extract' -ErrorAction Stop",
    ]);
    assert.equal(execCalls[0].options.windowsHide, true);
    assert.equal(execCalls[0].options.timeout, TIMEOUTS.INSTALL);
    assert.equal(typeof execCalls[0].options.env, "object");
  } finally {
    cp.execFile = originalExecFile;
    Object.defineProperty(process, "platform", originalPlatform);
    delete require.cache[downloadUtilsPath];
  }
});

test("extractArchive PowerShell fallback rejects with extraction error when PowerShell fails", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalExecFile = cp.execFile;

  Object.defineProperty(process, "platform", { value: "win32" });
  cp.execFile = (_command, _args, _options, callback) => {
    callback(new Error("Expand-Archive failed"));
  };

  const { extractArchive } = freshRequire({
    runSystemTar: async () => {
      throw new Error("tar extraction timed out");
    },
  });

  try {
    await assert.rejects(() => extractArchive("C:\\cache\\corrupt.zip", "C:\\cache\\extract"), {
      message: "Zip extraction failed: Expand-Archive failed",
    });
  } finally {
    cp.execFile = originalExecFile;
    Object.defineProperty(process, "platform", originalPlatform);
    delete require.cache[downloadUtilsPath];
  }
});

test("extractArchive PowerShell fallback runs without the inherited PSModulePath", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalExecFile = cp.execFile;
  const targets = new Set(["psmodulepath", "psexecutionpolicypreference", "openwhispr_test_keep"]);
  const savedEnv = [];
  for (const key of Object.keys(process.env)) {
    if (targets.has(key.toLowerCase())) {
      savedEnv.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  let env = null;

  Object.defineProperty(process, "platform", { value: "win32" });
  process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
  process.env.PSExecutionPolicyPreference = "AllSigned";
  process.env.LOCALWHISPR_TEST_KEEP = "1";
  cp.execFile = (_command, _args, options, callback) => {
    env = options.env;
    callback(null);
  };

  const { extractArchive } = freshRequire({
    runSystemTar: async () => {
      throw new Error("tar extraction timed out");
    },
  });

  try {
    await extractArchive("C:\\cache\\binary.zip", "C:\\cache\\extract");
    assert.equal(env.LOCALWHISPR_TEST_KEEP, "1");
    assert.equal(
      Object.keys(env).some((key) => key.toLowerCase() === "psmodulepath"),
      false
    );
    assert.equal(
      Object.keys(env).some((key) => key.toLowerCase() === "psexecutionpolicypreference"),
      false
    );
  } finally {
    cp.execFile = originalExecFile;
    Object.defineProperty(process, "platform", originalPlatform);
    for (const key of Object.keys(process.env)) {
      if (targets.has(key.toLowerCase())) delete process.env[key];
    }
    for (const [key, value] of savedEnv) process.env[key] = value;
    delete require.cache[downloadUtilsPath];
  }
});

test("extractArchive PowerShell fallback quotes apostrophe paths safely", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalExecFile = cp.execFile;
  const execCalls = [];

  Object.defineProperty(process, "platform", { value: "win32" });
  cp.execFile = (command, args, _options, callback) => {
    execCalls.push({ command, args });
    callback(null);
  };

  const archivePath = "C:\\Users\\O'Brien\\cache\\binary.zip";
  const destDir = "C:\\Users\\O'Brien\\cache\\extract";
  const { extractArchive } = freshRequire({
    runSystemTar: async () => {
      throw new Error("tar extraction timed out");
    },
  });

  try {
    await extractArchive(archivePath, destDir);
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].command, "powershell");
    assert.deepEqual(execCalls[0].args, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Expand-Archive -Force -LiteralPath 'C:\\Users\\O''Brien\\cache\\binary.zip' -DestinationPath 'C:\\Users\\O''Brien\\cache\\extract' -ErrorAction Stop",
    ]);
  } finally {
    cp.execFile = originalExecFile;
    Object.defineProperty(process, "platform", originalPlatform);
    delete require.cache[downloadUtilsPath];
  }
});

test(
  "extractArchive PowerShell fallback extracts a zip under apostrophe paths",
  { skip: process.platform !== "win32" },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "O'Brien-extract-"));
    const zipPath = writeZip(tmp, "binary.zip", Buffer.from(ZIP_FIXTURE_B64, "base64"));
    const dest = path.join(tmp, "out");
    fs.mkdirSync(dest);

    const { extractArchive } = freshRequire({
      runSystemTar: async () => {
        throw new Error("tar extraction timed out");
      },
    });

    try {
      await extractArchive(zipPath, dest);
      const content = fs.readFileSync(path.join(dest, "test-file.txt"), "utf8");
      assert.equal(content.trim(), "hello from test");
    } finally {
      delete require.cache[downloadUtilsPath];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

test(
  "extractArchive PowerShell fallback rejects when Expand-Archive fails",
  { skip: process.platform !== "win32" },
  async () => {
    const tmp = makeTmpDir();
    const zipPath = writeZip(tmp, "corrupt.zip", Buffer.from("not a zip file"));
    const dest = path.join(tmp, "out");
    fs.mkdirSync(dest);

    // Do not clear process.env.PSModulePath here: CI runs this test under pwsh so
    // extractZipWindows itself must strip PowerShell 7's PSModulePath before spawning
    // Windows PowerShell 5.1, letting 5.1 load its inbox Expand-Archive.
    try {
      const { extractArchive } = freshRequire({
        runSystemTar: async () => {
          throw new Error("tar extraction timed out");
        },
      });

      await assert.rejects(
        () => extractArchive(zipPath, dest),
        (error) => {
          assert.match(error.message, /^Zip extraction failed: /);
          // The first line echoes the command; the rest is PowerShell's stderr. Rule out
          // failures to start PowerShell or load Expand-Archive, which also reject. Error
          // IDs are checked because the messages around them are localized.
          const stderr = error.message.split("\n").slice(1).join("\n");
          assert.ok(stderr.trim(), "expected PowerShell to report the extraction error");
          assert.doesNotMatch(
            error.message,
            /\bENOENT\b|CommandNotFoundException|CouldNotAutoloadMatchingModule|Modules_ModuleNotFound|is not recognized|could not be loaded/
          );
          return true;
        }
      );
    } finally {
      delete require.cache[downloadUtilsPath];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);
