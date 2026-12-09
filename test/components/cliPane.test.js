const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");

const { createElement } = React;
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { findElement, installInteractiveDom } = require("../lib/interactiveDom");

const MOCKS = {
  "react-i18next": `
    const t = (key, vars) => vars ? key + ":" + JSON.stringify(vars) : key;
    export const useTranslation = () => ({ t, i18n: { language: "en" } });
  `,
  "/ui/button": `
    import React from "react";
    export function Button(props) { return React.createElement("button", props); }
  `,
  "/ui/badge": `
    import React from "react";
    export function Badge({ children, className }) {
      return React.createElement("span", { className }, children);
    }
  `,
  "/ui/dialog": `
    import React from "react";
    export function ConfirmDialog({ open, title, description, confirmText, cancelText, onConfirm, onOpenChange }) {
      if (!open) return null;
      return React.createElement(
        "div",
        { "data-testid": "confirm-dialog" },
        React.createElement("h3", null, title),
        React.createElement("p", null, description),
        React.createElement("button", { onClick: () => onOpenChange(false) }, cancelText),
        React.createElement("button", { onClick: () => { onConfirm(); onOpenChange(false); } }, confirmText)
      );
    }
  `,
  "/ui/useToast": `
    export const useToast = () => ({
      toast(payload) {
        globalThis.__toasts.push(payload);
      },
    });
  `,
};

function click(element) {
  element.dispatchEvent({
    type: "click",
    bubbles: true,
    button: 0,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  });
}

function makeStatus({
  onPath = false,
  claudeCli = "not_installed",
  codexCli = "outdated",
  opencodeCli = "installed",
  piCli = "not_installed",
  claudeApi = "not_installed",
} = {}) {
  return {
    cli: { onPath, resolvedPath: onPath ? "/usr/local/bin/openwhispr" : null },
    skills: {
      "openwhispr-cli": { available: true },
      "openwhispr-api": { available: true },
    },
    agents: [
      {
        id: "claude-code",
        name: "Claude Code",
        detected: true,
        statuses: {
          "openwhispr-cli": {
            state: claudeCli,
            displayPath: "~/.claude/skills/openwhispr-cli",
            legacy: false,
          },
          "openwhispr-api": {
            state: claudeApi,
            displayPath: "~/.claude/skills/openwhispr-api",
            legacy: false,
          },
        },
      },
      {
        id: "codex",
        name: "Codex",
        detected: true,
        statuses: {
          "openwhispr-cli": {
            state: codexCli,
            displayPath: "~/.agents/skills/openwhispr-cli",
            legacy: false,
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.agents/skills/openwhispr-api",
            legacy: false,
          },
        },
      },
      {
        id: "opencode",
        name: "OpenCode",
        detected: false,
        statuses: {
          "openwhispr-cli": {
            state: opencodeCli,
            displayPath: "~/.config/opencode/skills/openwhispr-cli",
            legacy: false,
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.config/opencode/skills/openwhispr-api",
            legacy: false,
          },
        },
      },
      {
        id: "pi",
        name: "Pi",
        detected: false,
        statuses: {
          "openwhispr-cli": {
            state: piCli,
            displayPath: "~/.pi/agent/skills/openwhispr-cli",
            legacy: false,
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.pi/agent/skills/openwhispr-api",
            legacy: false,
          },
        },
      },
    ],
  };
}

async function renderCliPane(t, { status, onInstall, onRemove }) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__toasts;
  });

  globalThis.__toasts = [];
  let currentStatus = status;

  installBrowserGlobals(t, {
    window: {
      addEventListener() {},
      removeEventListener() {},
      electronAPI: {
        agentSkillsStatus: async () => currentStatus,
        agentSkillsInstall: async (agentId, skillId, options) => {
          const result = await onInstall(agentId, skillId, options);
          if (result.nextStatus) currentStatus = result.nextStatus;
          return result.response;
        },
        agentSkillsRemove: async (agentId, skillId) => {
          const result = await onRemove(agentId, skillId);
          if (result.nextStatus) currentStatus = result.nextStatus;
          return result.response;
        },
      },
    },
  });

  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-cli-pane-test-",
    noExternal: ["react-i18next"],
    mockModules: MOCKS,
  });

  const { CliPane } = await vite.ssrLoadModule("/components/integrations/CliPane.tsx");
  root = createRoot(container);

  await React.act(async () => {
    root.render(
      createElement(CliPane, {
        title: "Command line",
        isPaid: true,
        onUpgrade: () => {},
        apiRestriction: null,
      })
    );
  });

  return { container };
}

test("CliPane shows PATH status, Node 20 note, agent list, and handles install/overwrite/remove/API toggle", async (t) => {
  const installCalls = [];
  const removeCalls = [];

  const { container } = await renderCliPane(t, {
    status: makeStatus({ onPath: false }),
    onInstall: async (agentId, skillId, options) => {
      installCalls.push({ agentId, skillId, options });
      if (agentId === "codex" && !options?.overwrite) {
        return {
          response: {
            ok: false,
            error: "exists",
            displayPath: "~/.agents/skills/openwhispr-cli",
          },
        };
      }
      return {
        response: {
          ok: true,
          status: { state: "installed", displayPath: `~/.claude/skills/${skillId}`, legacy: false },
        },
        nextStatus: makeStatus({
          onPath: false,
          claudeCli:
            agentId === "claude-code" && skillId === "openwhispr-cli"
              ? "installed"
              : "not_installed",
          codexCli: agentId === "codex" ? "installed" : "outdated",
          claudeApi:
            agentId === "claude-code" && skillId === "openwhispr-api"
              ? "installed"
              : "not_installed",
        }),
      };
    },
    onRemove: async (agentId, skillId) => {
      removeCalls.push({ agentId, skillId });
      return {
        response: {
          ok: true,
          removed: true,
          status: {
            state: "not_installed",
            displayPath: `~/.config/opencode/skills/${skillId}`,
            legacy: false,
          },
        },
        nextStatus: makeStatus({ onPath: false, opencodeCli: "not_installed" }),
      };
    },
  });

  // Not on PATH -> shows badge and Node 20 note
  assert.ok(container.textContent.includes("integrations.cli.pathStatus.notFound"));
  assert.ok(container.textContent.includes("integrations.cli.nodeRequirement"));
  assert.ok(container.textContent.includes("Claude Code"));
  assert.ok(container.textContent.includes("Codex"));
  assert.ok(container.textContent.includes("OpenCode"));
  assert.ok(container.textContent.includes("Pi"));

  // Click Install on Claude Code (first Install button)
  const installButton = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" && node.textContent.trim() === "integrations.cli.agentSkill.install"
  );
  assert.ok(installButton);
  await React.act(async () => {
    click(installButton);
  });
  assert.deepEqual(installCalls[0], {
    agentId: "claude-code",
    skillId: "openwhispr-cli",
    options: { overwrite: false },
  });

  // Click Update on Codex -> opens overwrite ConfirmDialog before replacing
  const updateButton = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" && node.textContent.trim() === "integrations.cli.agentSkill.update"
  );
  assert.ok(updateButton);
  await React.act(async () => {
    click(updateButton);
  });
  assert.deepEqual(installCalls[1], {
    agentId: "codex",
    skillId: "openwhispr-cli",
    options: { overwrite: false },
  });

  const confirmButton = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" &&
      node.textContent.trim() === "integrations.cli.agentSkill.overwriteConfirm"
  );
  assert.ok(confirmButton, "Overwrite confirmation dialog should appear");

  await React.act(async () => {
    click(confirmButton);
  });
  assert.deepEqual(installCalls[2], {
    agentId: "codex",
    skillId: "openwhispr-cli",
    options: { overwrite: true },
  });

  // Click Remove on OpenCode
  const removeButton = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" && node.textContent.trim() === "integrations.cli.agentSkill.remove"
  );
  assert.ok(removeButton);
  await React.act(async () => {
    click(removeButton);
  });
  assert.equal(removeCalls.length, 1);

  // Switch to API skill toggle and install openwhispr-api
  const apiToggle = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" &&
      node.textContent.trim() === "integrations.cli.agentSkill.skills.api"
  );
  assert.ok(apiToggle);
  await React.act(async () => {
    click(apiToggle);
  });
  assert.ok(container.textContent.includes("~/.claude/skills/openwhispr-api"));

  const apiInstallButton = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" && node.textContent.trim() === "integrations.cli.agentSkill.install"
  );
  assert.ok(apiInstallButton);
  await React.act(async () => {
    click(apiInstallButton);
  });
  assert.deepEqual(installCalls[3], {
    agentId: "claude-code",
    skillId: "openwhispr-api",
    options: { overwrite: false },
  });
});

test("CliPane hides Node 20 note when openwhispr is already on PATH", async (t) => {
  const { container } = await renderCliPane(t, {
    status: makeStatus({ onPath: true }),
    onInstall: async () => ({ response: { ok: true, status: {} } }),
    onRemove: async () => ({ response: { ok: true, status: {} } }),
  });

  assert.ok(container.textContent.includes("integrations.cli.pathStatus.found"));
  assert.equal(container.textContent.includes("integrations.cli.nodeRequirement"), false);
});
