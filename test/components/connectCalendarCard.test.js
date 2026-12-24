const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

async function mountCard(t, { platform, state = {} }) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  globalThis.window.electronAPI.getPlatform = () => platform;
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-connect-calendar-test-",
    mockModules: {
      "/hooks/useCalendarConnect": `
        export const calls = [];
        export const state = { connecting: null, error: null, appleDenied: false };
        export const useCalendarConnect = () => ({
          ...state,
          connect: async (provider) => calls.push(["connect", provider]),
          cancel: () => calls.push(["cancel"]),
        });
      `,
    },
  });
  const hook = await vite.ssrLoadModule("/hooks/useCalendarConnect");
  Object.assign(hook.state, state);
  const { default: ConnectCalendarCard } = await vite.ssrLoadModule(
    "/components/ConnectCalendarCard.tsx"
  );
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(ConnectCalendarCard)));
  const button = (label) =>
    findElement(container, (el) => el.tagName === "BUTTON" && el.textContent.trim() === label);
  const click = (el) =>
    React.act(async () =>
      el.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
    );
  return { container, calls: hook.calls, button, click };
}

test("each calendar connects in place, with Apple only on a Mac", async (t) => {
  const mac = await mountCard(t, { platform: "darwin" });
  for (const name of ["Google", "Outlook", "Apple"]) assert.ok(mac.button(name), name);
  await mac.click(mac.button("Outlook"));
  assert.deepEqual(mac.calls, [["connect", "microsoft"]]);
});

test("Windows and Linux offer Google and Outlook", async (t) => {
  const { button } = await mountCard(t, { platform: "win32" });
  assert.ok(button("Google"));
  assert.ok(button("Outlook"));
  assert.equal(button("Apple"), null);
});

test("a connect waiting on the browser can be called off", async (t) => {
  const { container, calls, button, click } = await mountCard(t, {
    platform: "darwin",
    state: { connecting: "google" },
  });
  assert.notEqual(button("Outlook").getAttribute("disabled"), null, "one connect at a time");
  assert.ok(
    findElement(container, (el) => el.textContent.startsWith("upcoming.finishInBrowser")),
    "says where the connect is waiting"
  );
  await click(button("common.cancel"));
  assert.deepEqual(calls, [["cancel"]]);
});

test("a denied Apple Calendar points to Privacy settings", async (t) => {
  const { button, click } = await mountCard(t, {
    platform: "darwin",
    state: { error: "denied", appleDenied: true },
  });
  let opened = 0;
  globalThis.window.electronAPI.openCalendarPrivacySettings = async () => opened++;
  await click(button("integrations.appleCalendar.openSettings"));
  assert.equal(opened, 1);
});

test("returns null on Windows/Linux in localOnly mode when no providers are available", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  globalThis.window.electronAPI.getPlatform = () => "win32";
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-connect-calendar-localonly-",
    mockModules: {
      "/hooks/useCalendarConnect": `
        export const useCalendarConnect = () => ({
          connecting: null,
          error: null,
          appleDenied: false,
          connect: async () => {},
          cancel: () => {},
        });
      `,
      "/stores/policyStore": `
        export const usePolicyStore = (sel) => sel({ localOnly: true });
      `,
    },
  });
  const { default: ConnectCalendarCard } = await vite.ssrLoadModule(
    "/components/ConnectCalendarCard.tsx"
  );
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(ConnectCalendarCard)));
  assert.equal(container.textContent.trim(), "");
});
