const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("Linux hotkey refusals reach the pill once and refresh the open Hold selector", async (t) => {
  const events = new EventEmitter();
  const pending = [];
  const refused = new Set();
  const requests = [];
  const shown = [];
  function refuse(hotkey) {
    refused.add(hotkey);
    pending.push({ hotkey, error: `Cannot hold ${hotkey}` });
    events.emit("unrecognized", hotkey);
  }
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onLinuxHotkeyUnrecognized(callback) {
          events.on("unrecognized", callback);
          return () => events.off("unrecognized", callback);
        },
        takeLinuxHotkeyRefusals: async () => pending.splice(0),
        async getHotkeyModeInfo(hotkeys) {
          requests.push(hotkeys);
          const unavailable = hotkeys.split(",").find((key) => refused.has(key));
          return {
            isUsingNativeShortcut: false,
            isUsingHyprland: false,
            supportsPushToTalk: !unavailable,
            pushToTalkUnavailableReason: unavailable ? `Cannot hold ${unavailable}` : null,
          };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-linux-refusal-" });
  const { useHotkeyModeInfo } = await vite.ssrLoadModule("/hooks/useHotkeyModeInfo.ts");
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  const toastProps = {
    toast: (notice) => shown.push(notice.description),
    dismiss() {},
    t: (k) => k,
  };
  let mode;
  function HotkeySurfaces() {
    mode = useHotkeyModeInfo("settings", "F8,Control+Plus");
    useMainProcessNotifications(toastProps);
    return null;
  }

  refuse("AltGr+F8");
  refuse("Control+AltGr");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(HotkeySurfaces)));
  assert.deepEqual(shown, ["Cannot hold AltGr+F8", "Cannot hold Control+AltGr"]);
  assert.equal(mode.supportsPushToTalk, true);
  await React.act(async () => events.emit("unrecognized", "Control+AltGr"));
  assert.equal(requests.length, 1, "an unrelated hotkey leaves the selector alone");

  await React.act(async () => refuse("Control+Plus"));
  assert.equal(mode.supportsPushToTalk, false);
  assert.equal(mode.pushToTalkUnavailableReason, "Cannot hold Control+Plus");
  assert.equal(shown.at(-1), "Cannot hold Control+Plus");
  await React.act(async () => root.render(null));
  assert.equal(events.listenerCount("unrecognized"), 0);
  await React.act(async () => root.render(React.createElement(HotkeySurfaces)));
  assert.equal(shown.length, 3, "the signal and a remount do not replay consumed notices");
});
