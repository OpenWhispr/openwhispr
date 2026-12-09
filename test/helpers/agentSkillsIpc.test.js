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

test("registerAgentSkillsIpc validates sender, arguments, options, and delegates valid calls", async () => {
  const ipcMain = createFakeIpcMain();
  const calls = [];
  const authorizedEvent = { sender: "control-panel" };
  const unauthorizedEvent = { sender: "agent-window" };

  const fakeInstaller = {
    getAgentSkillsStatus: async (options) => {
      calls.push(["status", options]);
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
        status: { state: "installed", displayPath: "~/.claude/skills/openwhispr-cli" },
      };
    },
    removeAgentSkill: (agentId, skillId) => {
      calls.push(["remove", agentId, skillId]);
      return {
        ok: true,
        removed: true,
        status: { state: "not_installed", displayPath: "~/.agents/skills/openwhispr-api" },
      };
    },
  };

  registerAgentSkillsIpc({
    ipcMain,
    installer: fakeInstaller,
    isAuthorizedSender: (event) => event === authorizedEvent,
  });

  // Unauthorized senders are blocked on all 3 channels
  assert.equal(await ipcMain.handlers.get("agent-skills-status")(unauthorizedEvent), null);
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(
      unauthorizedEvent,
      "claude-code",
      "openwhispr-cli"
    ),
    { ok: false, error: "unauthorized" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-remove")(
      unauthorizedEvent,
      "claude-code",
      "openwhispr-cli"
    ),
    { ok: false, error: "unauthorized" }
  );

  // Status accepts undefined or { refresh: boolean }, rejects invalid options/arrays
  const statusDefault = await ipcMain.handlers.get("agent-skills-status")(authorizedEvent);
  assert.equal(statusDefault.cli.onPath, true);
  const statusRefresh = await ipcMain.handlers.get("agent-skills-status")(authorizedEvent, {
    refresh: true,
  });
  assert.equal(statusRefresh.cli.onPath, true);
  assert.equal(await ipcMain.handlers.get("agent-skills-status")(authorizedEvent, []), null);
  assert.equal(
    await ipcMain.handlers.get("agent-skills-status")(authorizedEvent, { refresh: "yes" }),
    null
  );

  // Invalid install/remove inputs (including arrays & invalid skillId) are rejected
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(
      authorizedEvent,
      "bad-agent",
      "openwhispr-cli"
    ),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(authorizedEvent, "claude-code", "bad-skill"),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(
      authorizedEvent,
      "claude-code",
      "openwhispr-cli",
      { overwrite: "yes" }
    ),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(
      authorizedEvent,
      "claude-code",
      "openwhispr-cli",
      null
    ),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")(
      authorizedEvent,
      "claude-code",
      "openwhispr-cli",
      []
    ),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-remove")(
      authorizedEvent,
      "bad-agent",
      "openwhispr-cli"
    ),
    { ok: false, error: "invalid" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-remove")(authorizedEvent, "claude-code", "bad-skill"),
    { ok: false, error: "invalid" }
  );

  // Valid install (with and without options) & remove forward cleanly
  assert.equal(
    (
      await ipcMain.handlers.get("agent-skills-install")(
        authorizedEvent,
        "claude-code",
        "openwhispr-cli"
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await ipcMain.handlers.get("agent-skills-install")(
        authorizedEvent,
        "claude-code",
        "openwhispr-cli",
        { overwrite: true }
      )
    ).ok,
    true
  );
  assert.equal(
    (await ipcMain.handlers.get("agent-skills-remove")(authorizedEvent, "codex", "openwhispr-api"))
      .ok,
    true
  );

  assert.deepEqual(calls, [
    ["status", { refresh: false }],
    ["status", { refresh: true }],
    ["install", "claude-code", "openwhispr-cli", { overwrite: false }],
    ["install", "claude-code", "openwhispr-cli", { overwrite: true }],
    ["remove", "codex", "openwhispr-api"],
  ]);
});

test("registerAgentSkillsIpc catches unexpected installer errors cleanly", async () => {
  const ipcMain = createFakeIpcMain();
  registerAgentSkillsIpc({
    ipcMain,
    installer: {
      getAgentSkillsStatus: async () => {
        throw new Error("boom");
      },
      installAgentSkill: () => {
        throw new Error("boom");
      },
      removeAgentSkill: () => {
        throw new Error("boom");
      },
    },
  });

  assert.equal(await ipcMain.handlers.get("agent-skills-status")({}), null);
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-install")({}, "claude-code", "openwhispr-cli"),
    { ok: false, error: "unknown" }
  );
  assert.deepEqual(
    await ipcMain.handlers.get("agent-skills-remove")({}, "claude-code", "openwhispr-cli"),
    { ok: false, error: "unknown" }
  );
});
