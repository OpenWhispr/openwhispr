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
    export function Badge({ children, className, variant, title }) {
      return React.createElement("span", { className, "data-variant": variant, title }, children);
    }
  `,
  "/ui/dialog": `
    import React from "react";
    export function ConfirmDialog({ open, title, description, confirmText, cancelText, variant, onConfirm, onOpenChange }) {
      if (!open) return null;
      return React.createElement(
        "div",
        { "data-testid": "confirm-dialog", "data-variant": variant },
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

function agentRow(container, agentId) {
  return findElement(container, (node) => node.getAttribute?.("data-agent-id") === agentId);
}

function buttonWithText(root, text) {
  return findElement(root, (node) => node.tagName === "BUTTON" && node.textContent.trim() === text);
}

function makeStatus({
  onPath = false,
  cliAvailable = true,
  apiAvailable = true,
  claudeCli = "not_installed",
  codexCli = "outdated",
  opencodeCli = "installed",
  piCli = "not_installed",
  claudeApi = "not_installed",
} = {}) {
  return {
    cli: { onPath, resolvedPath: onPath ? "/usr/local/bin/openwhispr" : null },
    skills: {
      "openwhispr-cli": { available: cliAvailable },
      "openwhispr-api": { available: apiAvailable },
    },
    agents: [
      {
        id: "claude-code",
        name: "Claude Code",
        statuses: {
          "openwhispr-cli": {
            state: claudeCli,
            displayPath: "~/.claude/skills/openwhispr-cli",
          },
          "openwhispr-api": {
            state: claudeApi,
            displayPath: "~/.claude/skills/openwhispr-api",
          },
        },
      },
      {
        id: "codex",
        name: "Codex",
        statuses: {
          "openwhispr-cli": {
            state: codexCli,
            displayPath: "~/.agents/skills/openwhispr-cli",
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.agents/skills/openwhispr-api",
          },
        },
      },
      {
        id: "opencode",
        name: "OpenCode",
        statuses: {
          "openwhispr-cli": {
            state: opencodeCli,
            displayPath: "~/.config/opencode/skills/openwhispr-cli",
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.config/opencode/skills/openwhispr-api",
          },
        },
      },
      {
        id: "pi",
        name: "Pi",
        statuses: {
          "openwhispr-cli": {
            state: piCli,
            displayPath: "~/.pi/agent/skills/openwhispr-cli",
          },
          "openwhispr-api": {
            state: "not_installed",
            displayPath: "~/.pi/agent/skills/openwhispr-api",
          },
        },
      },
    ],
  };
}

async function renderCliPane(
  t,
  { status, onStatus, onInstall, onRemove, active = true, apiRestriction = null }
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__toasts;
  });

  globalThis.__toasts = [];
  let currentStatus = status;
  const focusListeners = new Set();
  const statusCalls = [];

  installBrowserGlobals(t, {
    window: {
      addEventListener(type, fn) {
        if (type === "focus") focusListeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === "focus") focusListeners.delete(fn);
      },
      electronAPI: {
        agentSkillsStatus: async (options) => {
          statusCalls.push(options);
          if (onStatus) return onStatus(options);
          return currentStatus;
        },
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

  const rerender = async (nextProps = {}) => {
    await React.act(async () => {
      root.render(
        createElement(CliPane, {
          title: "Command line",
          active,
          isPaid: true,
          onUpgrade: () => {},
          apiRestriction,
          ...nextProps,
        })
      );
    });
  };

  await rerender();

  return { container, focusListeners, statusCalls, rerender };
}

test("CliPane handles install, overwrite cancel/confirm, row-scoped remove, toasts, and API toggle", async (t) => {
  const installCalls = [];
  const removeCalls = [];

  const { container, statusCalls } = await renderCliPane(t, {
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
          status: { state: "installed", displayPath: `~/.claude/skills/${skillId}` },
        },
        nextStatus: makeStatus({
          onPath: false,
          claudeCli: "installed",
          codexCli: agentId === "codex" ? "installed" : "outdated",
          opencodeCli: "installed",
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
          status: { state: "not_installed", displayPath: `~/.config/opencode/skills/${skillId}` },
        },
        nextStatus: makeStatus({
          onPath: false,
          claudeCli: "installed",
          codexCli: "installed",
          opencodeCli: "not_installed",
        }),
      };
    },
  });

  assert.ok(container.textContent.includes("integrations.cli.pathStatus.notFound"));
  assert.ok(container.textContent.includes("integrations.cli.nodeRequirement"));

  // Install Claude Code CLI skill
  const claudeInstallBtn = buttonWithText(
    agentRow(container, "claude-code"),
    "integrations.cli.agentSkill.install"
  );
  assert.ok(claudeInstallBtn);
  await React.act(async () => click(claudeInstallBtn));
  assert.deepEqual(installCalls[0], {
    agentId: "claude-code",
    skillId: "openwhispr-cli",
    options: { overwrite: false },
  });
  assert.equal(globalThis.__toasts.at(-1).variant, "success");
  assert.ok(
    agentRow(container, "claude-code").textContent.includes(
      "integrations.cli.agentSkill.status.installed"
    )
  );

  // Update Codex -> opens destructive overwrite ConfirmDialog -> Cancel first
  const codexUpdateBtn = buttonWithText(
    agentRow(container, "codex"),
    "integrations.cli.agentSkill.update"
  );
  await React.act(async () => click(codexUpdateBtn));
  const dialog = findElement(
    container,
    (node) => node.getAttribute?.("data-testid") === "confirm-dialog"
  );
  assert.ok(dialog);
  assert.equal(dialog.getAttribute("data-variant"), "destructive");
  await React.act(async () => click(buttonWithText(dialog, "common.cancel")));
  assert.equal(
    findElement(container, (node) => node.getAttribute?.("data-testid") === "confirm-dialog"),
    null
  );
  assert.equal(installCalls.length, 2);

  // Update Codex again -> Confirm Replace
  await React.act(async () =>
    click(buttonWithText(agentRow(container, "codex"), "integrations.cli.agentSkill.update"))
  );
  await React.act(async () =>
    click(buttonWithText(container, "integrations.cli.agentSkill.overwriteConfirm"))
  );
  assert.deepEqual(installCalls[3], {
    agentId: "codex",
    skillId: "openwhispr-cli",
    options: { overwrite: true },
  });
  assert.equal(globalThis.__toasts.at(-1).variant, "success");

  // Row-scoped Remove on OpenCode specifically (NOT Codex!)
  const opencodeRemoveBtn = buttonWithText(
    agentRow(container, "opencode"),
    "integrations.cli.agentSkill.remove"
  );
  assert.ok(opencodeRemoveBtn);
  await React.act(async () => click(opencodeRemoveBtn));
  assert.deepEqual(removeCalls, [{ agentId: "opencode", skillId: "openwhispr-cli" }]);
  assert.ok(
    agentRow(container, "opencode").textContent.includes(
      "integrations.cli.agentSkill.status.notInstalled"
    )
  );

  // Manual Refresh button passes { refresh: true }
  const refreshBtn = findElement(
    container,
    (node) => node.getAttribute?.("aria-label") === "integrations.cli.pathStatus.refresh"
  );
  assert.ok(refreshBtn);
  const callsBeforeRefresh = statusCalls.length;
  await React.act(async () => click(refreshBtn));
  assert.equal(statusCalls.length, callsBeforeRefresh + 1);
  assert.deepEqual(statusCalls.at(-1), { refresh: true });

  // Switch to API skill and install for Claude Code
  await React.act(async () =>
    click(buttonWithText(container, "integrations.cli.agentSkill.skills.api"))
  );
  assert.ok(
    agentRow(container, "claude-code").textContent.includes("~/.claude/skills/openwhispr-api")
  );
  await React.act(async () =>
    click(buttonWithText(agentRow(container, "claude-code"), "integrations.cli.agentSkill.install"))
  );
  assert.deepEqual(installCalls.at(-1), {
    agentId: "claude-code",
    skillId: "openwhispr-api",
    options: { overwrite: false },
  });
});

test("CliPane gates focus listener on active prop and shows read-only symlink/invalid/unavailable states", async (t) => {
  const { container, focusListeners, statusCalls, rerender } = await renderCliPane(t, {
    active: false,
    status: makeStatus({
      onPath: true,
      cliAvailable: false,
      claudeCli: "symlink",
      codexCli: "invalid",
      opencodeCli: "installed",
    }),
    onInstall: async () => ({ response: { ok: false, error: "permission" } }),
    onRemove: async () => ({ response: { ok: false, error: "permission" } }),
  });

  // Inactive pane must not fetch or attach focus listener
  assert.equal(statusCalls.length, 0);
  assert.equal(focusListeners.size, 0);

  // Activating pane fetches status and attaches focus listener
  await rerender({ active: true });
  assert.equal(statusCalls.length, 1);
  assert.equal(focusListeners.size, 1);

  assert.ok(container.textContent.includes("integrations.cli.pathStatus.found"));
  assert.equal(container.textContent.includes("integrations.cli.nodeRequirement"), false);
  assert.ok(container.textContent.includes("integrations.cli.agentSkill.errors.unavailable"));

  // Symlink and invalid rows render read-only badges with no action buttons
  assert.ok(
    agentRow(container, "claude-code").textContent.includes(
      "integrations.cli.agentSkill.status.symlink"
    )
  );
  assert.equal(
    findElement(agentRow(container, "claude-code"), (node) => node.tagName === "BUTTON"),
    null
  );
  assert.ok(
    agentRow(container, "codex").textContent.includes("integrations.cli.agentSkill.status.invalid")
  );
  assert.equal(
    findElement(agentRow(container, "codex"), (node) => node.tagName === "BUTTON"),
    null
  );

  // Error toast surfaces when remove fails
  await React.act(async () =>
    click(buttonWithText(agentRow(container, "opencode"), "integrations.cli.agentSkill.remove"))
  );
  assert.equal(globalThis.__toasts.at(-1).variant, "destructive");
  assert.equal(globalThis.__toasts.at(-1).title, "integrations.cli.agentSkill.errors.permission");

  // Deactivating pane detaches focus listener
  await rerender({ active: false });
  assert.equal(focusListeners.size, 0);
});

test("CliPane recovers cleanly when initial status fetch fails", async (t) => {
  let attempt = 0;
  const { container } = await renderCliPane(t, {
    onStatus: async () => {
      attempt += 1;
      if (attempt === 1) return null;
      return makeStatus({ onPath: true });
    },
    onInstall: async () => ({ response: { ok: true } }),
    onRemove: async () => ({ response: { ok: true, removed: true } }),
  });

  assert.ok(container.textContent.includes("integrations.cli.agentSkill.loadError"));
  const retryBtn = buttonWithText(container, "integrations.cli.agentSkill.retry");
  assert.ok(retryBtn);

  await React.act(async () => click(retryBtn));
  assert.ok(container.textContent.includes("integrations.cli.pathStatus.found"));
  assert.ok(agentRow(container, "claude-code"));
});
