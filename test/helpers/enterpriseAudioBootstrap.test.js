const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const bootstrapModulePath = require.resolve("../../src/helpers/enterpriseAudioBootstrap");
const originalLoad = Module._load;

function loadBootstrapModule(execFile) {
  delete require.cache[bootstrapModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "node:child_process" && parent?.filename === bootstrapModulePath) {
      return { execFile };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(bootstrapModulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function saveEnvKeys(names) {
  const targets = new Set(names.map((name) => name.toLowerCase()));
  const saved = [];
  for (const key of Object.keys(process.env)) {
    if (targets.has(key.toLowerCase())) {
      saved.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (targets.has(key.toLowerCase())) delete process.env[key];
    }
    for (const [key, value] of saved) process.env[key] = value;
  };
}

test("assertProtectedBootstrap isolates Windows PowerShell env and overrides OW_BOOTSTRAP_PATH case-insensitively", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const restoreEnv = saveEnvKeys([
    "PSModulePath",
    "PSExecutionPolicyPreference",
    "OW_BOOTSTRAP_PATH",
    "OPENWHISPR_TEST_KEEP",
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-bootstrap-win-"));
  const file = path.join(tmpDir, "enterprise-audio-bootstrap.json");
  fs.writeFileSync(file, "{}", "utf8");

  const calls = [];
  const { assertProtectedBootstrap } = loadBootstrapModule((command, args, options, callback) => {
    calls.push({ command, args, options });
    callback(null, "", "");
  });

  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
    process.env.PSExecutionPolicyPreference = "Restricted";
    process.env.ow_bootstrap_path = "C:\\stale\\bootstrap.json";
    process.env.OPENWHISPR_TEST_KEEP = "1";

    await assertProtectedBootstrap(file);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "powershell.exe");
    assert.deepEqual(calls[0].args.slice(0, 3), [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    assert.equal(calls[0].options.windowsHide, true);
    const { env } = calls[0].options;
    assert.equal(env.OPENWHISPR_TEST_KEEP, "1");
    assert.equal(env.OW_BOOTSTRAP_PATH, file);
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toLowerCase() === "ow_bootstrap_path"),
      ["OW_BOOTSTRAP_PATH"]
    );
    assert.equal(
      Object.keys(env).some((key) => key.toLowerCase() === "psmodulepath"),
      false
    );
    assert.equal(
      Object.keys(env).some((key) => key.toLowerCase() === "psexecutionpolicypreference"),
      false
    );
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    restoreEnv();
    delete require.cache[bootstrapModulePath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("assertProtectedBootstrap rejects with BOOTSTRAP_NOT_PROTECTED when Windows ACL check fails", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-bootstrap-win-"));
  const file = path.join(tmpDir, "enterprise-audio-bootstrap.json");
  fs.writeFileSync(file, "{}", "utf8");

  const { assertProtectedBootstrap } = loadBootstrapModule(
    (_command, _args, _options, callback) => {
      callback(new Error("exit 1"));
    }
  );

  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    await assert.rejects(() => assertProtectedBootstrap(file), {
      code: "BOOTSTRAP_NOT_PROTECTED",
    });
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    delete require.cache[bootstrapModulePath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
