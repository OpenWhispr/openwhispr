const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("macOS accessibility checks follow the onboarding feature gate", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  let accessibilityChecks = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        checkAccessibilityPermission: async () => {
          accessibilityChecks += 1;
          return false;
        },
        checkMicrophoneAccess: async () => ({ granted: false }),
        checkPasteTools: async () => ({
          platform: "darwin",
          available: true,
          method: "cgevent",
          requiresPermission: true,
          tools: [],
        }),
      },
    },
  });
  const container = installHookDom(t);

  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeIntervals = new Set();
  let nextIntervalId = 1;
  globalThis.setInterval = () => {
    const id = nextIntervalId++;
    activeIntervals.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => activeIntervals.delete(id);
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-permissions-accessibility-gate-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t }; }
      `,
    },
  });
  const { usePermissions } = await vite.ssrLoadModule("/hooks/usePermissions.ts");

  let macAccessibilityChecksEnabled = false;
  function Harness() {
    usePermissions(undefined, { macAccessibilityChecksEnabled });
    return null;
  }

  root = createRoot(container);
  const render = async () => {
    await React.act(async () => {
      root.render(React.createElement(Harness));
      await Promise.resolve();
    });
  };

  await render();
  assert.equal(accessibilityChecks, 0);
  assert.equal(activeIntervals.size, 0);

  macAccessibilityChecksEnabled = true;
  await render();
  assert.equal(accessibilityChecks, 1);
  assert.equal(activeIntervals.size, 1);

  macAccessibilityChecksEnabled = false;
  await render();
  assert.equal(accessibilityChecks, 1);
  assert.equal(activeIntervals.size, 0);
});

test("macOS accessibility grant clears skipped and dismissed paste-notice flags", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  let granted = false;
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      accessibilitySkipped: "true",
      pastePermissionNoticeDismissed: "true",
    },
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        checkAccessibilityPermission: async () => granted,
        checkMicrophoneAccess: async () => ({ granted: true }),
        checkPasteTools: async () => ({
          platform: "darwin",
          available: true,
          method: "cgevent",
          requiresPermission: true,
          tools: [],
        }),
      },
    },
  });
  const container = installHookDom(t);

  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let pollCallback = null;
  globalThis.setInterval = (cb) => {
    pollCallback = cb;
    return 1;
  };
  globalThis.clearInterval = () => {
    pollCallback = null;
  };
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-permissions-accessibility-clear-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t }; }
      `,
    },
  });
  const { usePermissions } = await vite.ssrLoadModule("/hooks/usePermissions.ts");

  function Harness() {
    usePermissions();
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
    await Promise.resolve();
  });

  assert.equal(storage.getItem("accessibilitySkipped"), "true");
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), "true");
  assert.ok(pollCallback, "polling should be active while accessibility is denied");

  granted = true;
  await React.act(async () => {
    pollCallback();
    await Promise.resolve();
  });

  assert.equal(storage.getItem("accessibilitySkipped"), null);
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), null);
  assert.equal(pollCallback, null, "polling should stop once accessibility is granted");
});

test("macOS requestAccessibilityPermission clears skipped flags when already granted", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  let granted = false;
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      accessibilitySkipped: "true",
      pastePermissionNoticeDismissed: "true",
    },
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        checkAccessibilityPermission: async () => granted,
        checkMicrophoneAccess: async () => ({ granted: true }),
        checkPasteTools: async () => ({
          platform: "darwin",
          available: true,
          method: "cgevent",
          requiresPermission: true,
          tools: [],
        }),
      },
    },
  });
  const container = installHookDom(t);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-permissions-accessibility-request-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t }; }
      `,
    },
  });
  const { usePermissions } = await vite.ssrLoadModule("/hooks/usePermissions.ts");

  let hook;
  function Harness() {
    hook = usePermissions(undefined, { macAccessibilityChecksEnabled: false });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
    await Promise.resolve();
  });

  granted = true;
  await React.act(async () => {
    await hook.requestAccessibilityPermission();
  });

  assert.equal(hook.accessibilityPermissionGranted, true);
  assert.equal(storage.getItem("accessibilitySkipped"), null);
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), null);
});

for (const platform of ["win32", "linux"]) {
  test(`${platform} auto-grant does not clear macOS accessibilitySkipped flags`, async (t) => {
    let root = null;
    t.after(async () => {
      if (root) await React.act(async () => root.unmount());
    });

    const { storage } = installBrowserGlobals(t, {
      initialStorage: {
        accessibilitySkipped: "true",
        pastePermissionNoticeDismissed: "true",
      },
      window: {
        electronAPI: {
          getPlatform: () => platform,
          checkPasteTools: async () => ({
            platform,
            available: true,
            method: platform === "win32" ? "sendinput" : "uinput",
            requiresPermission: false,
            tools: [],
          }),
        },
      },
    });
    const container = installHookDom(t);

    const vite = await createRendererServer(t, {
      cachePrefix: `openwhispr-permissions-${platform}-guard-`,
      noExternal: ["react-i18next"],
      mockModules: {
        "react-i18next": `
          const t = (key) => key;
          export function useTranslation() { return { t }; }
        `,
      },
    });
    const { usePermissions } = await vite.ssrLoadModule("/hooks/usePermissions.ts");

    let hook;
    function Harness() {
      hook = usePermissions();
      return null;
    }

    root = createRoot(container);
    await React.act(async () => {
      root.render(React.createElement(Harness));
      await Promise.resolve();
    });
    await React.act(async () => {
      await hook.requestAccessibilityPermission();
    });

    assert.equal(storage.getItem("accessibilitySkipped"), "true", platform);
    assert.equal(storage.getItem("pastePermissionNoticeDismissed"), "true", platform);
  });
}
