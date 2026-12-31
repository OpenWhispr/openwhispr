const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

let target;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    sessionId: "test-session",
    _autoLearnEnabled: false,
    textEditMonitor: null,
    selectionManager: null,
  };
  Ctor.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
  assert.ok(handlers.get("paste-text"), "paste-text must be registered");
});

test.after(() => {
  Module._load = originalLoad;
});

test("paste-text reports an onboarding demo no-op without invoking the clipboard", async () => {
  let pasteCalls = 0;
  target.windowManager = { isOnboardingDemoActive: () => true };
  target.clipboardManager = {
    pasteText: async () => {
      pasteCalls += 1;
    },
  };

  const result = await handlers.get("paste-text")({ sender: {} }, "demo transcript");

  assert.deepEqual(result, { success: true, pasted: false });
  assert.equal(pasteCalls, 0);
});

test("paste-text reports pasted only after the clipboard paste completes", async () => {
  const pastes = [];
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async (text, options) => {
      pastes.push({ text, options });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "normal transcript");

  assert.deepEqual(result, { success: true, pasted: true });
  assert.equal(pastes.length, 1);
});

test("paste-text preserves a clipboard-only fallback as not pasted", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false });
});

test("paste-text on Linux hands back the keyboard the assistant panel took before pasting", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const [platform, expected] of [
      ["linux", ["blur", "return", "paste"]],
      ["win32", ["blur", "paste"]],
    ]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const order = [];
      target.windowManager = {
        isOnboardingDemoActive: () => false,
        mainWindow: {
          isDestroyed: () => false,
          isFocused: () => true,
          blur: () => order.push("blur"),
        },
        // blur() leaves X focus on the Linux pill, so the paste would land
        // there instead of the user's app.
        returnLinuxKeyboardFocus: () => order.push("return"),
      };
      target.clipboardManager = {
        pasteText: async () => {
          order.push("paste");
        },
      };

      await handlers.get("paste-text")({ sender: { id: 1 } }, "dictated with the panel open");

      assert.deepEqual(order, expected, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("paste-text tells the renderer why a paste was held back", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, reason: "modifiers-held" }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "held transcript");

  assert.deepEqual(result, { success: true, pasted: false, reason: "modifiers-held" });
});

test("paste-text does not schedule AutoLearn monitoring after a clipboard-only fallback", async (t) => {
  const originalSetTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  global.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const monitored = [];
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    lastTargetPid: 42,
    activateTargetPid: async () => true,
    startMonitoring: (...args) => monitored.push(args),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false });
  assert.deepEqual(monitored, []);
});

test("paste-text serializes only a copied Accessibility denial and skips AutoLearn", async (t) => {
  const originalTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  let scheduled = 0;
  global.setTimeout = () => {
    scheduled += 1;
    return 1;
  };
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    activateTargetPid: async () => true,
    startMonitoring: () => assert.fail("must not monitor denial"),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async (_text, options) => {
      assert.equal(options.silentAccessibilityCheck, true);
      throw Object.assign(new Error("internal detail"), {
        code: "ACCESSIBILITY_PERMISSION_REQUIRED",
        clipboardCopied: true,
      });
    },
  };
  assert.deepEqual(
    await handlers.get("paste-text")({ sender: {} }, "final text", {
      silentAccessibilityCheck: false,
    }),
    {
      success: false,
      pasted: false,
      code: "ACCESSIBILITY_PERMISSION_REQUIRED",
      clipboardCopied: true,
    }
  );
  assert.equal(scheduled, 0);
});

test("paste-text preserves rejection for generic errors and unconfirmed clipboard writes", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  for (const error of [
    new Error("accessibility mentioned in an unrelated failure"),
    Object.assign(new Error("not copied"), { code: "ACCESSIBILITY_PERMISSION_REQUIRED" }),
  ]) {
    target.clipboardManager = {
      pasteText: async () => {
        throw error;
      },
    };
    await assert.rejects(
      handlers.get("paste-text")({ sender: {} }, "text"),
      (thrown) => thrown === error
    );
  }
});

test("Accessibility settings opens the macOS system pane and reports launch failure", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    delete electronStub.shell.openExternal;
  });
  const urls = [];
  electronStub.shell.openExternal = async (url) => {
    urls.push(url);
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), { success: true });
  assert.deepEqual(urls, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  ]);
  electronStub.shell.openExternal = async () => {
    throw new Error("launch failed");
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), {
    success: false,
    error: "launch failed",
  });
});

test("macOS 27.3 opens Privacy & Security and requests input-posting access", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const version = process.getSystemVersion;
  const clipboardManager = target.clipboardManager;
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.getSystemVersion = () => "27.3";
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (version) process.getSystemVersion = version;
    else delete process.getSystemVersion;
    target.clipboardManager = clipboardManager;
    delete electronStub.shell.openExternal;
  });
  const actions = [];
  electronStub.shell.openExternal = async (url) => actions.push(url);
  target.clipboardManager = {
    requestPostEventAccess: () => actions.push("request"),
  };

  assert.deepEqual(await handlers.get("open-accessibility-settings")(), { success: true });
  assert.deepEqual(actions, [
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension",
    "request",
  ]);

  // Only the app-control grant moved to the picker; other panes keep their links.
  actions.length = 0;
  assert.deepEqual(await handlers.get("open-microphone-settings")(), { success: true });
  assert.deepEqual(actions, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  ]);
});

test("paste-text identifies a missing-Accessibility fallback without turning it into an error", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, reason: "accessibility-missing" }),
  };
  assert.deepEqual(await handlers.get("paste-text")({ sender: {} }, "synthetic text"), {
    success: true,
    pasted: false,
    reason: "accessibility-missing",
  });
});

test("paste-text forwards targetAppName and appControlScoped for per-app paste denials", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({
      pasted: false,
      reason: "accessibility-missing",
      targetAppName: "Mail",
      appControlScoped: true,
    }),
  };
  assert.deepEqual(await handlers.get("paste-text")({ sender: {} }, "synthetic text"), {
    success: true,
    pasted: false,
    reason: "accessibility-missing",
    targetAppName: "Mail",
    appControlScoped: true,
  });

  target.clipboardManager = {
    pasteText: async () => {
      throw Object.assign(new Error("denied"), {
        code: "ACCESSIBILITY_PERMISSION_REQUIRED",
        clipboardCopied: true,
        targetAppName: "Mail",
      });
    },
  };
  assert.deepEqual(await handlers.get("paste-text")({ sender: {} }, "synthetic text"), {
    success: false,
    pasted: false,
    code: "ACCESSIBILITY_PERMISSION_REQUIRED",
    clipboardCopied: true,
    targetAppName: "Mail",
  });
});

test("raw paste skips smart spacing and AutoLearn", async (t) => {
  const originalSetTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  global.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const monitored = [];
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    lastTargetPid: 42,
    activateTargetPid: async () => true,
    startMonitoring: (...args) => monitored.push(args),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  const pastes = [];
  target.clipboardManager = {
    pasteText: async (text, options) => {
      pastes.push({ text, options });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la", { raw: true });

  assert.deepEqual(result, { success: true, pasted: true });
  assert.deepEqual(
    pastes.map((paste) => paste.text),
    ["ls -la"]
  );
  assert.equal("raw" in pastes[0].options, false, "the option stays in this handler");
  assert.deepEqual(monitored, []);
});

test("a normal paste still adds its smart space", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  const pastes = [];
  target.clipboardManager = {
    pasteText: async (text) => {
      pastes.push(text);
    },
  };

  await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la");

  assert.deepEqual(pastes, ["ls -la "]);
});

test("raw paste still hands focus back on Linux and Windows", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const [platform, expected] of [
      ["linux", ["blur", "return", "paste ls -la"]],
      ["win32", ["blur", "paste ls -la"]],
    ]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const order = [];
      target.windowManager = {
        isOnboardingDemoActive: () => false,
        mainWindow: {
          isDestroyed: () => false,
          isFocused: () => true,
          blur: () => order.push("blur"),
        },
        returnLinuxKeyboardFocus: () => order.push("return"),
      };
      target.clipboardManager = {
        pasteText: async (text) => {
          order.push(`paste ${text}`);
        },
      };

      await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la", { raw: true });

      assert.deepEqual(order, expected, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("only an explicit Insert gives up panel focus, then validates the original session", async () => {
  const actions = [];
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  target.windowManager = {
    agentWindow: {
      window: {
        webContents: sender,
        isDestroyed: () => false,
        isFocused: () => true,
        blur: () => actions.push("blur"),
      },
    },
  };
  target.selectionManager = {
    captureSelectedText: async (options) => {
      actions.push(options);
      return { status: "editable", sessionId: "original" };
    },
    pasteAtCapturedTarget: async (id, text, { webContents }) => {
      assert.equal(webContents, sender);
      actions.push([id, text]);
      return { success: false, code: "target_changed" };
    },
  };
  const capture = await handlers.get("capture-selected-text")(event, { probeEditable: true });
  const paste = handlers.get("paste-at-captured-target");
  await paste(event, capture.sessionId, "Automatic");
  const result = await paste(event, capture.sessionId, "Manual", { manual: true });
  assert.deepEqual(result, { success: false, code: "target_changed" });
  assert.deepEqual(actions, [
    { assistant: true, probeEditable: true },
    ["original", "Automatic"],
    "blur",
    ["original", "Manual"],
  ]);
});

test("capture-selected-text forwards boolean fallbackToClipboard only when true", async () => {
  const received = [];
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  target.windowManager = { agentWindow: null };
  target.selectionManager = {
    captureSelectedText: async (options) => {
      received.push(options);
      return { status: "none" };
    },
  };

  await handlers.get("capture-selected-text")(event, { fallbackToClipboard: true });
  await handlers.get("capture-selected-text")(event, { fallbackToClipboard: "yes" });
  await handlers.get("capture-selected-text")(event, {});

  assert.deepEqual(received, [
    { assistant: false, probeEditable: false, fallbackToClipboard: true },
    { assistant: false, probeEditable: false },
    { assistant: false, probeEditable: false },
  ]);
});

test("manual Insert waits for async panel blur before selectionManager checks webContents.isFocused()", async () => {
  const { EventEmitter } = require("events");
  const panel = new EventEmitter();
  let focused = true;
  const sender = {
    mainFrame: {},
    isDestroyed: () => false,
    isFocused: () => focused,
  };
  const event = { sender, senderFrame: sender.mainFrame };
  Object.assign(panel, {
    webContents: sender,
    isDestroyed: () => false,
    isFocused: () => focused,
    blur: () => {
      setTimeout(() => {
        focused = false;
        panel.emit("blur");
      }, 10);
    },
  });
  let focusedAtPaste = null;
  target.windowManager = { agentWindow: { window: panel } };
  target.selectionManager = {
    hasCaretSession: (id) => id === "valid-session",
    pasteAtCapturedTarget: async (_id, _text, { webContents }) => {
      focusedAtPaste = webContents.isFocused();
      return { success: !focusedAtPaste };
    },
  };
  const paste = handlers.get("paste-at-captured-target");
  // Expired session must not blur the panel.
  await paste(event, "expired-session", "Manual", { manual: true });
  assert.equal(focused, true);

  const result = await paste(event, "valid-session", "Manual", { manual: true });
  assert.equal(focusedAtPaste, false);
  assert.deepEqual(result, { success: true });
});

test("manual Insert on Linux and Windows delegates focus release to agentWindow._setKeyboardFocus(false)", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const platform of ["linux", "win32"]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const calls = [];
      let focused = true;
      const sender = {
        mainFrame: {},
        isDestroyed: () => false,
        isFocused: () => focused,
      };
      const event = { sender, senderFrame: sender.mainFrame };
      target.windowManager = {
        agentWindow: {
          window: {
            webContents: sender,
            isDestroyed: () => false,
            isFocused: () => focused,
            blur: () => calls.push("raw-blur"),
          },
          _setKeyboardFocus: (val, opts) => {
            calls.push(["setKeyboardFocus", val, Boolean(opts?.force)]);
            focused = val;
          },
        },
      };
      target.selectionManager = {
        hasCaretSession: () => true,
        pasteAtCapturedTarget: async (_id, _text, { webContents }) => ({
          success: !webContents.isFocused(),
        }),
      };
      const result = await handlers.get("paste-at-captured-target")(event, "s1", "Hi", {
        manual: true,
      });
      assert.deepEqual(calls, [["setKeyboardFocus", false, true]], platform);
      assert.deepEqual(result, { success: true }, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("AgentWindowManager._setKeyboardFocus(false, { force: true }) releases focus even when keyboardFocus is false on win32 and linux", () => {
  const { AgentWindowManager } = require("../../src/helpers/agentWindowManager");
  for (const platform of ["win32", "linux"]) {
    const actions = [];
    const manager = new AgentWindowManager({}, { platform });
    manager.keyboardFocus = false;
    manager.window = {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      blur: () => actions.push("blur"),
      setFocusable: (v) => actions.push(["setFocusable", v]),
      hide: () => actions.push("hide"),
      showInactive: () => actions.push("showInactive"),
    };
    // Without force, an already-untracked keyboardFocus state stays a no-op.
    manager._setKeyboardFocus(false);
    assert.deepEqual(actions, [], `${platform} non-forced release must be a no-op`);

    // With force (manual Insert), OS focus is still released back to the target app.
    manager._setKeyboardFocus(false, { force: true });
    if (platform === "win32") {
      assert.deepEqual(actions, ["blur", ["setFocusable", false]]);
    } else {
      assert.deepEqual(actions, [["setFocusable", false], "hide", "showInactive"]);
    }
  }
});

test("manual Insert polls webContents.isFocused() until focus drops on darwin and linux without waiting for a blur event", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const platform of ["darwin", "linux"]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      let focused = true;
      const sender = {
        mainFrame: {},
        isDestroyed: () => false,
        isFocused: () => focused,
      };
      const event = { sender, senderFrame: sender.mainFrame };
      const dropFocusLater = () => {
        setTimeout(() => {
          focused = false;
        }, 35);
      };
      target.windowManager = {
        agentWindow: {
          window: {
            webContents: sender,
            isDestroyed: () => false,
            isFocused: () => focused,
            blur: dropFocusLater,
          },
          _setKeyboardFocus: dropFocusLater,
        },
      };
      let focusedAtPaste = null;
      target.selectionManager = {
        hasCaretSession: () => true,
        pasteAtCapturedTarget: async (_id, _text, { webContents }) => {
          focusedAtPaste = webContents.isFocused();
          return { success: !focusedAtPaste };
        },
      };

      const start = Date.now();
      const result = await handlers.get("paste-at-captured-target")(event, "s-poll", "Hi", {
        manual: true,
      });
      const elapsed = Date.now() - start;

      assert.equal(focusedAtPaste, false, `${platform} must wait for webContents focus to settle`);
      assert.deepEqual(result, { success: true }, platform);
      assert.ok(
        elapsed < 220,
        `${platform} must exit polling promptly once unfocused (${elapsed}ms)`
      );
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("paste-text keeps the focus handoff delay after activating another app", async (t) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => {
    Object.defineProperty(process, "platform", original);
    target.textEditMonitor = null;
  });
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const confirmed = [];
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async (_text, options) => confirmed.push(options.targetConfirmed),
  };
  for (const alreadyFrontmost of [true, false]) {
    target.textEditMonitor = {
      lastTargetPid: 42,
      activateTargetPid: async (onAlreadyFrontmost) => {
        if (alreadyFrontmost) onAlreadyFrontmost();
        return true;
      },
    };
    await handlers.get("paste-text")({ sender: {} }, "text", { targetConfirmed: true });
  }
  assert.deepEqual(confirmed, [true, false]);
});
