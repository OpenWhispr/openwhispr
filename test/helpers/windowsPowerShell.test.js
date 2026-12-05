const test = require("node:test");
const assert = require("node:assert/strict");

const { windowsPowerShellEnv } = require("../../src/helpers/windowsPowerShell");

test("windowsPowerShellEnv drops PSModulePath whatever its case and keeps the rest", () => {
  const env = windowsPowerShellEnv(
    {},
    { PATH: "C:\bin", PSModulePath: "C:\pwsh7", psmodulepath: "x", HOME: "h" }
  );
  assert.deepEqual(env, { PATH: "C:\bin", HOME: "h" });
});

test("windowsPowerShellEnv adds the extra variables after filtering", () => {
  const env = windowsPowerShellEnv({ OW_BOOTSTRAP_PATH: "C:\f" }, { PSMODULEPATH: "x", A: "1" });
  assert.deepEqual(env, { A: "1", OW_BOOTSTRAP_PATH: "C:\f" });
});

test("windowsPowerShellEnv does not mutate the environment it reads", () => {
  const source = { PSModulePath: "x", A: "1" };
  windowsPowerShellEnv({}, source);
  assert.deepEqual(source, { PSModulePath: "x", A: "1" });
});
