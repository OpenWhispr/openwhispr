const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("update hook shares listeners, but each mounted owner reads initial status", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null;
  });
  const calls = { status: 0, info: 0, listen: 0, dispose: 0 };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: async () => {
          calls.status++;
          return {
            updateAvailable: false,
            updateDownloaded: false,
            isDevelopment: false,
            isSupported: true,
          };
        },
        getUpdateInfo: async () => {
          calls.info++;
          return null;
        },
        onUpdateAvailable: () => {
          calls.listen++;
          return () => calls.dispose++;
        },
      },
    },
  });
  const container = installHookDom(t);
  const { useUpdater } = require("../../src/hooks/useUpdater.ts");
  root = createRoot(container);
  function Owner() {
    useUpdater();
    return null;
  }
  const render = (second) =>
    React.act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Owner, { key: "control" }),
          second && React.createElement(Owner, { key: "settings" })
        )
      )
    );

  await render(false);
  assert.deepEqual(calls, { status: 1, info: 1, listen: 1, dispose: 0 });
  await render(true);
  assert.deepEqual(calls, { status: 2, info: 2, listen: 1, dispose: 0 });
  await render(false);
  assert.equal(calls.dispose, 0, "the control owner keeps the shared listener");
  await React.act(async () => root.unmount());
  root = null;
  assert.equal(calls.dispose, 1);
});

test("a late status snapshot fills in policy while preserving a newer download", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null;
  });
  const statusReplies = [];
  const infoReplies = [];
  let downloadedListener;
  let disposals = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: () => new Promise((resolve) => statusReplies.push(resolve)),
        getUpdateInfo: () => new Promise((resolve) => infoReplies.push(resolve)),
        onUpdateDownloaded: (listener) => {
          downloadedListener = listener;
          return () => disposals++;
        },
      },
    },
  });
  const container = installHookDom(t);
  const { useUpdater } = require("../../src/hooks/useUpdater.ts");
  let current;
  function Owner() {
    const { status, info } = useUpdater();
    current = { status, info };
    return null;
  }
  root = createRoot(container);
  await React.act(async () =>
    root.render(React.createElement(React.StrictMode, null, React.createElement(Owner)))
  );
  assert.equal(statusReplies.length, 2, "StrictMode restarts the request Effect");
  assert.equal(disposals, 1, "the first setup releases its listener");

  await React.act(async () => downloadedListener(null, { version: "new" }));
  assert.equal(current.status.updateDownloaded, true);
  await React.act(async () => {
    for (const reply of statusReplies) {
      reply({
        updateAvailable: true,
        updateDownloaded: false,
        isDevelopment: false,
        isSupported: true,
        policyReady: true,
        updateMode: "always_on",
        effectiveAutoUpdatesEnabled: true,
      });
    }
  });
  assert.equal(current.status.updateDownloaded, true, "late status must not roll back the event");
  assert.equal(current.status.updateAvailable, true, "downloaded events only set updateDownloaded");
  assert.equal(current.status.policyReady, true);
  assert.equal(current.status.updateMode, "always_on");
  assert.equal(current.status.effectiveAutoUpdatesEnabled, true);
  assert.equal(infoReplies.length, 1, "an unmounted setup must not chain another request");
  await React.act(async () => infoReplies[0]({ version: "old" }));
  assert.equal(current.info.version, "new", "late info must not replace event info");
  await React.act(async () => root.unmount());
  root = null;
  assert.equal(disposals, 2);
});

test("stale getUpdateInfo replies cannot repopulate info after not-available or policy block, and block clears installStalled", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null;
  });
  const infoReplies = [];
  let onStatusChanged;
  let onNotAvailable;
  let onDownloaded;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: async () => ({
          updateAvailable: true,
          updateDownloaded: false,
          isDevelopment: false,
          isSupported: true,
          policyReady: true,
          updateMode: "user_choice",
        }),
        getUpdateInfo: () => new Promise((resolve) => infoReplies.push(resolve)),
        installUpdate: async () => ({ success: true }),
        onUpdateStatusChanged: (listener) => {
          onStatusChanged = listener;
          return () => {};
        },
        onUpdateNotAvailable: (listener) => {
          onNotAvailable = listener;
          return () => {};
        },
        onUpdateDownloaded: (listener) => {
          onDownloaded = listener;
          return () => {};
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-updater-m4-",
  });
  const { useUpdater } = await vite.ssrLoadModule("/hooks/useUpdater.ts");
  let current;
  function Owner() {
    current = useUpdater();
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Owner)));
  assert.equal(infoReplies.length, 1);

  // onUpdateNotAvailable while initial getUpdateInfo is in flight discards the stale reply.
  await React.act(async () => onNotAvailable(null, {}));
  await React.act(async () => infoReplies[0]({ version: "1.9.0", releaseNotes: "<p>Stale</p>" }));
  assert.equal(current.info, null, "stale init info must not show after onUpdateNotAvailable");

  // Policy block -> unblock -> re-block while unblock's getUpdateInfo is in flight.
  await React.act(async () =>
    onStatusChanged({
      updateAvailable: false,
      updateDownloaded: false,
      isDevelopment: false,
      isSupported: true,
      policyReady: true,
      updateMode: "it_managed",
    })
  );
  await React.act(async () =>
    onStatusChanged({
      updateAvailable: true,
      updateDownloaded: false,
      isDevelopment: false,
      isSupported: true,
      policyReady: true,
      updateMode: "user_choice",
    })
  );
  assert.equal(infoReplies.length, 2);
  await React.act(async () =>
    onStatusChanged({
      updateAvailable: false,
      updateDownloaded: false,
      isDevelopment: false,
      isSupported: true,
      policyReady: true,
      updateMode: "it_managed",
    })
  );
  await React.act(async () => infoReplies[1]({ version: "2.0.0", releaseNotes: "<p>Blocked</p>" }));
  assert.equal(current.info, null, "stale unblock info must not show after policy re-blocks");

  // Policy block clears a pending installStalled flag.
  await React.act(async () =>
    onStatusChanged({
      updateAvailable: true,
      updateDownloaded: true,
      isDevelopment: false,
      isSupported: true,
      policyReady: true,
      updateMode: "user_choice",
    })
  );
  await React.act(async () => onDownloaded(null, { version: "2.0.0" }));
  let stallCallback;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 10000) return realSetTimeout(callback, delay, ...args);
    stallCallback = callback;
    return 1;
  };
  try {
    await React.act(async () => current.installUpdate());
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  await React.act(async () => stallCallback());
  assert.equal(current.installStalled, true);
  await React.act(async () =>
    onStatusChanged({
      updateAvailable: false,
      updateDownloaded: false,
      isDevelopment: false,
      isSupported: true,
      policyReady: true,
      updateMode: "it_managed",
    })
  );
  assert.equal(current.installStalled, false, "policy block must reset installStalled");
  await React.act(async () => root.unmount());
  root = null;
});

test("an unrelated status change while getUpdateInfo is in flight keeps the reply", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null;
  });
  const status = {
    updateAvailable: true,
    updateDownloaded: false,
    isDevelopment: false,
    isSupported: true,
    policyReady: true,
    updateMode: "user_choice",
  };
  let resolveInfo;
  let onStatusChanged;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: async () => status,
        getUpdateInfo: () => new Promise((resolve) => (resolveInfo = resolve)),
        onUpdateStatusChanged: (listener) => {
          onStatusChanged = listener;
          return () => {};
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-updater-info-" });
  const { useUpdater } = await vite.ssrLoadModule("/hooks/useUpdater.ts");
  let current;
  function Owner() {
    current = useUpdater();
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Owner)));

  await React.act(async () => onStatusChanged({ ...status, autoUpdatesEnabled: false }));
  await React.act(async () => resolveInfo({ version: "2.0.0", releaseNotes: "<p>New</p>" }));
  assert.equal(current.info?.version, "2.0.0");
  await React.act(async () => root.unmount());
  root = null;
});

test("a block then unblock bounce while initial getUpdateInfo is in flight drops the stale pre-block reply", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null;
  });
  const allowedStatus = {
    updateAvailable: true,
    updateDownloaded: false,
    isDevelopment: false,
    isSupported: true,
    policyReady: true,
    updateMode: "user_choice",
  };
  const infoReplies = [];
  let onStatusChanged;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: async () => allowedStatus,
        getUpdateInfo: () => new Promise((resolve) => infoReplies.push(resolve)),
        onUpdateStatusChanged: (listener) => {
          onStatusChanged = listener;
          return () => {};
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-updater-bounce-" });
  const { useUpdater } = await vite.ssrLoadModule("/hooks/useUpdater.ts");
  let current;
  function Owner() {
    current = useUpdater();
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Owner)));
  assert.equal(infoReplies.length, 1);

  await React.act(async () =>
    onStatusChanged({ ...allowedStatus, updateAvailable: false, updateMode: "it_managed" })
  );
  await React.act(async () => onStatusChanged(allowedStatus));
  assert.equal(infoReplies.length, 2, "unblocking initiates a fresh getUpdateInfo read");

  await React.act(async () =>
    infoReplies[0]({ version: "1.9.0", releaseNotes: "<p>Stale pre-block</p>" })
  );
  assert.equal(
    current.info,
    null,
    "pre-block getUpdateInfo reply must be dropped even after policy unblocks"
  );

  await React.act(async () =>
    infoReplies[1]({ version: "2.1.0", releaseNotes: "<p>Fresh post-unblock</p>" })
  );
  assert.equal(current.info?.version, "2.1.0");
  await React.act(async () => root.unmount());
  root = null;
});
