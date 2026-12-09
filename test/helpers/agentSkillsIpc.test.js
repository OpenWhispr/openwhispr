const test = require("node:test");
const assert = require("node:assert/strict");

const { registerAgentSkillsIpc } = require("../../src/helpers/agentSkillsIpc");

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
}

test("registerAgentSkillsIpc validates arguments and delegates valid calls", async () => {
  const ipcMain = createFakeIpcMain();
  const calls = [];
  const fakeInstaller = {
    getAgentSkillsStatus: async () => {
      calls.push(["status"]);
      return {
        cli: { onPath: true, resolvedPath: "/usr/local/bin/openwhispr" },
        skills: {},
        agents: [],
      };
    },
    installAgentSkill: (agentId, skillId, options) => {
      calls.push(["install", agentId, skillId, options]);
      return {
        ok: true,
        status: {
          state: "installed",
          displayPath: "~/.claude/skills/openwhispr-cli",
          legacy: false,
        },
      };
    },
    removeAgentSkill: (agentId, skillId) => {
      calls.push(["remove", agentId, skillId]);
      return { ok: true, removed: true };
    },
  };

  registerAgentSkillsIpc({ ipcMain, installer: fakeInstaller });

  assert.equal(ipcMain.handlers.has("agent-skills-status"), true);
  assert.equal(ipcMain.handlers.has("agent-skills-install"), true);
  assert.equal(ipcMain.handlers.has("agent-skills-remove"), true);

  const statusResult = await ipcMain.handlers.get("agent-skills-status")({});
  assert.equal(statusResult.cli.onPath, true);

  // Invalid inputs are rejected before touching the installer
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")({}, "bad-agent", "openwhispr-cli"),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")({}, "claude-code", "bad-skill"),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")({}, "claude-code", "openwhispr-cli", {
      overwrite: "yes",
    }),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")({}, "claude-code", "openwhispr-cli", null),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-remove")({}, "bad-agent", "openwhispr-cli"),
    { ok: false, error: "invalid" }
  );

  // Valid install & remove forward cleanly
  const installResult = await ipcMain.handlers.get("agent-skills-install")(
    {},
    "claude-code",
    "openwhispr-cli",
    { overwrite: true }
  );
  assert.equal(installResult.ok, true);

  const removeResult = await ipcMain.handlers.get("agent-skills-remove")(
    {},
    "codex",
    "openwhispr-api"
  );
  assert.equal(removeResult.ok, true);

  assert.deepEqual(calls, [
    ["status"],
    ["install", "claude-code", "openwhispr-cli", { overwrite: true }],
    ["remove", "codex", "openwhispr-api"],
  ]);
});
