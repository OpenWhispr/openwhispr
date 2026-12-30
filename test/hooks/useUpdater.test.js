const assert = require("node:assert/strict");
const test = require("node:test");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

test("only a policy refusal turns a download result into an error", async (t) => {
  const results = [];
  installBrowserGlobals(t, {
    window: { electronAPI: { downloadUpdate: async () => results.shift() } },
  });
  const { useUpdater } = await import("../../src/hooks/useUpdater.ts");
  let updater;
  function Probe() {
    updater = useUpdater();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));

  const unsupported = {
    success: false,
    message: "Updates are installed through the system package manager",
  };
  results.push(unsupported);
  assert.deepEqual(await updater.downloadUpdate(), unsupported);

  results.push({
    success: false,
    code: "UPDATES_MANAGED_BY_ORG",
    message: "Your organization manages updates.",
  });
  await assert.rejects(updater.downloadUpdate(), { code: "UPDATES_MANAGED_BY_ORG" });
});

test("the update info a policy block cleared comes back once updates are allowed", async (t) => {
  const React = require("react");
  const { installHappyDom } = require("../lib/happyDomDialog");
  const { happyWindow, createRoot } = await installHappyDom();
  const status = {
    updateAvailable: false,
    updateDownloaded: true,
    updateMode: "user_choice",
    isDevelopment: false,
    isSupported: true,
  };
  let onStatus;
  happyWindow.electronAPI = {
    getUpdateStatus: async () => status,
    getUpdateInfo: async () => ({ version: "99.0.0" }),
    onUpdateStatusChanged: (callback) => {
      onStatus = callback;
      return () => {};
    },
  };
  const { useUpdater } = await import("../../src/hooks/useUpdater.ts");
  let updater;
  function Probe() {
    updater = useUpdater();
    return null;
  }
  const root = createRoot(happyWindow.document.createElement("div"));
  t.after(async () => {
    await React.act(async () => root.unmount());
    await happyWindow.happyDOM.close();
  });
  await React.act(async () => root.render(createElement(Probe)));
  assert.equal(updater.info?.version, "99.0.0");

  await React.act(async () => onStatus({ ...status, updateMode: "it_managed" }));
  assert.equal(updater.info, null);
  await React.act(async () => onStatus(status));
  assert.equal(updater.info?.version, "99.0.0");
});

test("the install deadline starts once main has saved the app's work, however long that takes", async (t) => {
  const React = require("react");
  const { installHappyDom } = require("../lib/happyDomDialog");
  const { happyWindow, createRoot } = await installHappyDom();
  let answer;
  let onDownloaded;
  happyWindow.electronAPI = {
    getUpdateStatus: async () => ({
      updateAvailable: true,
      updateDownloaded: true,
      updateMode: "user_choice",
      isDevelopment: false,
      isSupported: true,
    }),
    getUpdateInfo: async () => ({ version: "99.0.0" }),
    onUpdateDownloaded: (callback) => {
      onDownloaded = callback;
      return () => {};
    },
    installUpdate: () => new Promise((resolve) => (answer = resolve)),
  };
  const { useUpdater } = await import("../../src/hooks/useUpdater.ts");
  let updater;
  function Probe() {
    updater = useUpdater();
    return null;
  }
  const root = createRoot(happyWindow.document.createElement("div"));
  const deadlines = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) =>
    delay === 10000 ? deadlines.push(callback) : realSetTimeout(callback, delay, ...args);
  t.after(async () => {
    globalThis.setTimeout = realSetTimeout;
    await React.act(async () => root.unmount());
    await happyWindow.happyDOM.close();
  });
  await React.act(async () => root.render(createElement(Probe)));
  await React.act(async () => onDownloaded?.(null, { version: "99.0.0" }));

  let installing;
  await React.act(async () => {
    installing = updater.installUpdate();
  });
  assert.equal(updater.isInstalling, true);
  assert.equal(deadlines.length, 0, "the user may still be answering");
  await React.act(async () => {
    answer({ success: false, cancelled: true });
    await installing;
  });
  assert.equal(updater.isInstalling, false, "kept open");
  assert.equal(deadlines.length, 0);

  await React.act(async () => {
    installing = updater.installUpdate();
  });
  await React.act(async () => {
    answer({ success: false, message: "No update available to install" });
    await assert.rejects(installing, /No update available to install/);
  });
  assert.equal(updater.isInstalling, false, "non-coded failure clears installing state");
  assert.equal(deadlines.length, 0, "non-coded failure does not arm stall timer");

  await React.act(async () => {
    installing = updater.installUpdate();
  });
  await React.act(async () => {
    answer({ success: true });
    await installing;
  });
  assert.equal(updater.isInstalling, true);
  assert.equal(deadlines.length, 1);
  await React.act(async () => deadlines[0]());
  assert.deepEqual([updater.isInstalling, updater.installStalled], [false, true]);
});

test("a rejected macOS staging status update reverts to downloadable while preserving update info", async (t) => {
  const React = require("react");
  const { installHappyDom } = require("../lib/happyDomDialog");
  const { happyWindow, createRoot } = await installHappyDom();
  let onStatus;
  let onDownloaded;
  let downloadCalls = 0;
  const baseStatus = {
    updateAvailable: true,
    updateDownloaded: false,
    stagedUpdate: false,
    updateMode: "user_choice",
    isDevelopment: false,
    isSupported: true,
  };
  happyWindow.electronAPI = {
    getUpdateStatus: async () => baseStatus,
    getUpdateInfo: async () => ({ version: "99.0.0" }),
    onUpdateStatusChanged: (callback) => {
      onStatus = callback;
      return () => {};
    },
    onUpdateDownloaded: (callback) => {
      onDownloaded = callback;
      return () => {};
    },
    downloadUpdate: async () => {
      downloadCalls += 1;
      return { success: true };
    },
  };
  const { useUpdater } = await import("../../src/hooks/useUpdater.ts");
  let updater;
  function Probe() {
    updater = useUpdater();
    return null;
  }
  const root = createRoot(happyWindow.document.createElement("div"));
  t.after(async () => {
    await React.act(async () => root.unmount());
    await happyWindow.happyDOM.close();
  });
  await React.act(async () => root.render(createElement(Probe)));

  await React.act(async () => onDownloaded?.(null, { version: "99.0.0" }));
  assert.equal(updater.status.updateDownloaded, true);
  assert.equal(updater.info?.version, "99.0.0");

  await React.act(async () => onStatus?.(baseStatus));
  assert.equal(updater.status.updateDownloaded, false);
  assert.equal(updater.status.updateAvailable, true);
  assert.equal(updater.info?.version, "99.0.0");

  await React.act(async () => {
    await updater.downloadUpdate();
  });
  assert.equal(downloadCalls, 1);
});
