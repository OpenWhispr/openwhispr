const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

function click(el) {
  el.dispatchEvent({
    type: "click",
    bubbles: true,
    button: 0,
    preventDefault() {},
  });
}

function findAll(root, predicate, results = []) {
  if (predicate(root)) results.push(root);
  for (const child of root.childNodes || []) findAll(child, predicate, results);
  return results;
}

async function mountCalendarsPane(t, { electronAPI = {}, systemAudioGranted = false } = {}) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let mcalListener = null;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        onMcalConnectionChanged: (cb) => {
          mcalListener = cb;
          return () => {
            mcalListener = null;
          };
        },
        ...electronAPI,
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-calendars-pane-reconnect-test-",
    mockModules: {
      "/hooks/useSystemAudioPermission": `
        export const useSystemAudioPermission = () => ({
          granted: ${systemAudioGranted},
          mode: "native",
          request: async () => {
            globalThis.__audioRequests = (globalThis.__audioRequests || 0) + 1;
            return false;
          },
          openSettings: () => {},
        });
      `,
      "/utils/systemAudioAccess": `
        export const canManageSystemAudioInApp = () => true;
      `,
    },
  });
  globalThis.__audioRequests = 0;
  t.after(() => {
    delete globalThis.__audioRequests;
  });
  const { CalendarsPane } = await vite.ssrLoadModule("/components/integrations/CalendarsPane.tsx");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(CalendarsPane, { title: "Calendars" }));
  });

  return {
    container,
    useSettingsStore,
    emitMcalChanged: (accounts) => React.act(async () => mcalListener?.({ accounts })),
    getAudioRequests: () => globalThis.__audioRequests,
  };
}

test("CalendarsPane shows reconnect only for refused Microsoft accounts and hides Connected when none sync", async (t) => {
  const { container, emitMcalChanged } = await mountCalendarsPane(t);
  const hasText = (text) => container.textContent.includes(text);
  const reconnectButtons = () =>
    findAll(
      container,
      (el) =>
        el.tagName === "BUTTON" && (el.getAttribute("aria-label") || "").startsWith("Reconnect ")
    );

  // Empty state: Connect button shown, no Connected badge, no reconnect prompt.
  assert.equal(hasText("Connect Microsoft Calendar"), true);
  assert.equal(hasText("Connected"), false);
  assert.equal(hasText("Microsoft Calendar needs to be reconnected."), false);
  assert.equal(reconnectButtons().length, 0);

  // Mixed accounts: Connected badge stays visible; only expired account shows message + Reconnect.
  await emitMcalChanged([
    { email: "expired@corp.test", needsReconnect: true },
    { email: "works@corp.test" },
  ]);
  assert.equal(hasText("Connected"), true);
  assert.equal(hasText("Microsoft Calendar needs to be reconnected."), true);
  const buttons = reconnectButtons();
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].getAttribute("aria-label"), "Reconnect expired@corp.test");

  // All accounts refused: Connected badge is hidden.
  await emitMcalChanged([{ email: "expired@corp.test", needsReconnect: true }]);
  assert.equal(hasText("Connected"), false);
  assert.equal(hasText("Microsoft Calendar needs to be reconnected."), true);
  assert.equal(reconnectButtons().length, 1);
});

test("clicking Reconnect bypasses System Audio gate, passes loginHint, supports cancel, and preserves account order", async (t) => {
  const oauthCalls = [];
  const cancelledIds = [];
  let resolveOAuth;
  const { container, useSettingsStore, emitMcalChanged, getAudioRequests } =
    await mountCalendarsPane(t, {
      systemAudioGranted: false,
      electronAPI: {
        mcalStartOAuth: (requestId, options) => {
          oauthCalls.push({ requestId, options });
          return new Promise((resolve) => {
            resolveOAuth = resolve;
          });
        },
        calendarCancelConnect: (requestId) => {
          cancelledIds.push(requestId);
          resolveOAuth?.({ success: false, error: "oauth_cancelled" });
        },
      },
    });

  await emitMcalChanged([
    { email: "expired@corp.test", needsReconnect: true },
    { email: "works@corp.test" },
  ]);

  const reconnectBtn = () =>
    findElement(
      container,
      (el) =>
        el.tagName === "BUTTON" && el.getAttribute("aria-label") === "Reconnect expired@corp.test"
    );
  const cancelBtn = () =>
    findElement(container, (el) => el.tagName === "BUTTON" && el.textContent === "Cancel");

  // Start reconnect: bypasses System Audio, passes loginHint, disables button, shows Cancel,
  // and keeps the healthy row's Unlink icon hidden (opacity-0, not opacity-50).
  await React.act(async () => click(reconnectBtn()));
  assert.equal(getAudioRequests(), 0);
  assert.equal(oauthCalls.length, 1);
  assert.deepEqual(oauthCalls[0].options, { loginHint: "expired@corp.test" });
  assert.equal(reconnectBtn().getAttribute("disabled") !== null, true);
  assert.equal(container.textContent.includes("Finish connecting in your browser"), true);
  assert.ok(cancelBtn());
  const unlinkButtons = findAll(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "Disconnect"
  );
  assert.equal(unlinkButtons.length, 2);
  assert.equal(unlinkButtons[1].getAttribute("class").includes("opacity-0"), true);
  assert.equal(unlinkButtons[1].getAttribute("class").includes("opacity-50"), false);

  // Cancel aborts in-flight OAuth cleanly without error dialog.
  await React.act(async () => click(cancelBtn()));
  assert.equal(cancelledIds.length, 1);
  assert.equal(reconnectBtn().getAttribute("disabled") !== null, false);
  assert.equal(container.textContent.includes("Connection Failed"), false);

  // If follow-up sync immediately re-flags the account, needsReconnect is preserved.
  await React.act(async () => click(reconnectBtn()));
  await React.act(async () => {
    resolveOAuth({
      success: true,
      email: "expired@corp.test",
      tenantId: "tenant-1",
      needsReconnect: true,
    });
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, [
    { email: "expired@corp.test", tenantId: "tenant-1", needsReconnect: true },
    { email: "works@corp.test" },
  ]);
  assert.ok(reconnectBtn());

  // Successful reconnect clears needsReconnect and keeps expired@corp.test in first position.
  await React.act(async () => click(reconnectBtn()));
  await React.act(async () => {
    resolveOAuth({ success: true, email: "expired@corp.test", tenantId: "tenant-1" });
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, [
    { email: "expired@corp.test", tenantId: "tenant-1" },
    { email: "works@corp.test" },
  ]);
  assert.equal(useSettingsStore.getState().mcalConnected, true);
  assert.equal(reconnectBtn(), null);
});
