const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

async function mountHook(t, { platform, saved, effective, active }) {
  const { dom, render } = await mountAuditDom(t);
  globalThis.__hotkeyPlatform = platform;
  t.after(() => delete globalThis.__hotkeyPlatform);
  const listeners = {};
  const subscribe = (name) => (callback) => {
    listeners[name] = callback;
    return () => delete listeners[name];
  };
  dom.electronAPI = {
    getEffectiveDefaultHotkey: async () => effective,
    getActiveDictationKey: async () => active,
    onHotkeyFallbackUsed: subscribe("fallbackUsed"),
    onWindowsPushToTalkUnavailable: subscribe("listenerBlocked"),
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-recommended-hotkey-",
    mockModules: {
      "/utils/platform": `export const getPlatform = () => globalThis.__hotkeyPlatform; export const getCachedPlatform = getPlatform;`,
      "/utils/logger": `export default { warn() {} };`,
    },
  });
  const { useRecommendedDictationHotkey } = await vite.ssrLoadModule(
    "/components/onboarding/useRecommendedDictationHotkey.ts"
  );
  const state = {};
  function Harness() {
    const [dictation, setDictation] = React.useState(saved);
    state.recommended = useRecommendedDictationHotkey(setDictation);
    state.dictation = dictation;
    return null;
  }
  await render(React.createElement(Harness));
  return {
    state,
    listeners,
    unmount: () => render(null),
    emit: (name, data) => React.act(async () => listeners[name](data)),
  };
}

test("a Right Ctrl the blocked Windows listener can't watch gives way to the active shortcut", async (t) => {
  const { state, listeners, emit, unmount } = await mountHook(t, {
    platform: "win32",
    saved: "RightControl",
    effective: "Control+Super",
  });
  assert.deepEqual(state, { recommended: "Control+Super", dictation: "RightControl" });

  await emit("listenerBlocked", { reason: "binary_not_found", message: "" });
  assert.equal(state.dictation, "RightControl", "a notice without a shortcut changes nothing");

  await emit("listenerBlocked", { reason: "startup_failed", message: "", hotkey: "F9,F10" });
  assert.deepEqual(state, { recommended: "F9", dictation: "F9" });

  await unmount();
  assert.deepEqual(listeners, {});
});

for (const { name, active, expected } of [
  { name: "the shortcut main registered", active: "F9", expected: "F9" },
  {
    name: "the fallback while main still holds the default",
    active: "Control+Super",
    expected: "F8",
  },
  { name: "the fallback when nothing is active", active: null, expected: "F8" },
]) {
  test(`onboarding opened after the Windows listener failed takes ${name}`, async (t) => {
    const { state } = await mountHook(t, {
      platform: "win32",
      saved: "RightControl",
      effective: "F8",
      active,
    });
    assert.deepEqual(state, { recommended: expected, dictation: expected });
  });
}

test("Linux replaces only an unregistrable default, never the user's own shortcut", async (t) => {
  const { state } = await mountHook(t, {
    platform: "linux",
    saved: "Control+R",
    effective: "F8",
    active: "F8",
  });
  assert.deepEqual(state, { recommended: "F8", dictation: "Control+R" });
});
