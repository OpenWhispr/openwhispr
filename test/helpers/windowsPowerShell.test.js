const test = require("node:test");
const assert = require("node:assert/strict");

const { windowsPowerShellEnv } = require("../../src/helpers/windowsPowerShell");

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

test("windowsPowerShellEnv strips PSModulePath and PSExecutionPolicyPreference case-insensitively", () => {
  const env = windowsPowerShellEnv(
    {},
    {
      PATH: "C:\\bin",
      PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules",
      psmodulepath: "x",
      PSExecutionPolicyPreference: "Restricted",
      psexecutionpolicypreference: "AllSigned",
      HOME: "h",
    }
  );
  assert.deepEqual(env, { PATH: "C:\\bin", HOME: "h" });
});

test("windowsPowerShellEnv replaces inherited keys from extra case-insensitively", () => {
  const env = windowsPowerShellEnv(
    { OW_BOOTSTRAP_PATH: "C:\\new\\bootstrap.json" },
    {
      PSMODULEPATH: "x",
      ow_bootstrap_path: "C:\\old\\bootstrap.json",
      A: "1",
    }
  );
  assert.deepEqual(env, { A: "1", OW_BOOTSTRAP_PATH: "C:\\new\\bootstrap.json" });
});

test("windowsPowerShellEnv omits keys set to undefined in extra and removes matching inherited keys", () => {
  const env = windowsPowerShellEnv(
    { FOO: undefined, BAR: undefined, KEEP: "2" },
    { foo: "inherited", KEEP: "1", OTHER: "3" }
  );
  assert.deepEqual(env, { OTHER: "3", KEEP: "2" });
  assert.equal(Object.hasOwn(env, "FOO"), false);
  assert.equal(Object.hasOwn(env, "foo"), false);
  assert.equal(Object.hasOwn(env, "BAR"), false);
});

test("windowsPowerShellEnv reads process.env by default", () => {
  const restore = saveEnvKeys([
    "PSModulePath",
    "PSExecutionPolicyPreference",
    "LOCALWHISPR_TEST_KEEP",
  ]);
  try {
    process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
    process.env.PSExecutionPolicyPreference = "AllSigned";
    process.env.LOCALWHISPR_TEST_KEEP = "1";

    const env = windowsPowerShellEnv();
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
    restore();
  }
});

test("windowsPowerShellEnv does not mutate the source env or extra objects", () => {
  const source = { PSModulePath: "x", ow_bootstrap_path: "old", A: "1" };
  const extra = { OW_BOOTSTRAP_PATH: "new", A: undefined };
  windowsPowerShellEnv(extra, source);
  assert.deepEqual(source, { PSModulePath: "x", ow_bootstrap_path: "old", A: "1" });
  assert.deepEqual(extra, { OW_BOOTSTRAP_PATH: "new", A: undefined });
});
