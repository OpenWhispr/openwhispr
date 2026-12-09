const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");
const translations = require("../../src/locales/en/translation.json");
const click = (button) => button.dispatchEvent({ type: "click", bubbles: true, button: 0 });

async function setup(t, mockModules = {}) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__recoveryCardProps;
  });
  installBrowserGlobals(t, { window: { location: { search: "", pathname: "/" } } });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-recovery-card-",
    mockModules,
  });
  const [{ default: i18n }, { initReactI18next }] = await Promise.all([
    vite.ssrLoadModule("i18next"),
    vite.ssrLoadModule("react-i18next"),
  ]);
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: translations } },
    interpolation: { escapeValue: false },
  });
  root = createRoot(container);
  return {
    container,
    vite,
    render: async (element) => React.act(async () => root.render(element)),
    unmount: async () => {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("permission toasts persist through actions and compose close with provider dismissal", async (t) => {
  const h = await setup(t, {
    "/dictation/DictationErrorCard": `export function DictationErrorCard(props) { globalThis.__recoveryCardProps=props; return null; }`,
  });
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  for (const title of ["Permission needed", "Settings could not open"]) {
    await React.act(async () =>
      context.toast({
        title,
        presentation: "dictation-error",
        duration: 0,
        dismissible: true,
        onClose: () => events.push("closed"),
        actions: [
          {
            label: "Settings",
            dismissOnClick: false,
            onClick: async () => events.push("settings"),
          },
          { label: "Copy", dismissOnClick: false, onClick: async () => true },
        ],
      })
    );
    let card = globalThis.__recoveryCardProps;
    assert.equal(card.progressDuration, 0);
    await React.act(async () => card.onAction(card.actions[0]));
    assert.equal(await card.onAction(card.actions[1]), true, "Toast forwards Copy result");
    await React.act(async () => t.mock.timers.tick(60001));
    assert.equal(context.toastCount, 1);
    card = globalThis.__recoveryCardProps;
    assert.equal(typeof card.onDismiss, "function");
    await React.act(async () => card.onDismiss());
    await React.act(async () => t.mock.timers.tick(201));
    assert.equal(context.toastCount, 0);
  }
  assert.deepEqual(events, ["settings", "closed", "settings", "closed"]);
  await React.act(async () =>
    context.toast({ title: "Short", presentation: "dictation-error", actions: [] })
  );
  assert.equal(typeof globalThis.__recoveryCardProps.onDismiss, "function");
  await React.act(async () => t.mock.timers.tick(3001));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(context.toastCount, 0, "generic timer unchanged");
  await React.act(async () =>
    context.toast({
      title: "Locked",
      presentation: "dictation-error",
      dismissible: false,
      actions: [],
    })
  );
  assert.equal(globalThis.__recoveryCardProps.onDismiss, undefined);
  await React.act(async () => t.mock.timers.tick(3001));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(context.toastCount, 0);
  await React.act(async () =>
    context.toast({
      title: "Transcript",
      presentation: "dictation-error",
      onClose: () => events.push("before"),
      actions: [{ label: "View transcript", onClick: () => events.push("view") }],
    })
  );
  const card = globalThis.__recoveryCardProps;
  await React.act(async () => card.onAction(card.actions[0]));
  assert.deepEqual(events.slice(-2), ["before", "view"]);
});

test("real card keeps copy local, guards pending clicks, resets feedback and renders shortcut keycaps", async (t) => {
  const h = await setup(t);
  const { DictationErrorCard } = await h.vite.ssrLoadModule(
    "/components/dictation/DictationErrorCard.tsx"
  );
  let resolveCopy,
    calls = 0,
    closed = 0;
  const action = {
    label: "Copy to clipboard",
    icon: "copy",
    dismissOnClick: false,
    feedback: { successLabel: "Copied", failureLabel: "Copy failed" },
    onClick: () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveCopy = resolve;
      });
    },
  };
  const props = {
    title: "Allow automatic pasting",
    description: "Paste with Cmd+V.",
    descriptionHotkey: "Cmd+V",
    actions: [action],
    onAction: (value) => value.onClick(),
    onDismiss: () => {
      closed += 1;
    },
  };
  await h.render(React.createElement(DictationErrorCard, props));
  const getCopy = () =>
    findElement(
      h.container,
      (e) =>
        e.tagName === "BUTTON" && e.textContent !== "" && e.getAttribute("aria-label") !== "Close"
    );
  assert.ok(findElement(h.container, (e) => e.tagName === "KBD" && e.textContent === "⌘"));
  assert.ok(findElement(h.container, (e) => e.tagName === "KBD" && e.textContent === "V"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [result, label] of [
    [true, "Copied"],
    [false, "Copy failed"],
    [undefined, "Copy to clipboard"],
  ]) {
    const previousCalls = calls;
    await React.act(async () => {
      click(getCopy());
      click(getCopy());
    });
    assert.equal(calls, previousCalls + 1);
    assert.notEqual(getCopy().getAttribute("disabled"), null);
    await React.act(async () => resolveCopy(result));
    assert.equal(getCopy().textContent.trim(), label);
    assert.equal(closed, 0);
    await React.act(async () => t.mock.timers.tick(1801));
    assert.equal(getCopy().textContent.trim(), "Copy to clipboard");
  }
  action.onClick = async () => {
    throw new Error("copy rejected");
  };
  await React.act(async () => click(getCopy()));
  assert.equal(getCopy().textContent.trim(), "Copy failed");
  action.onClick = () =>
    new Promise((resolve) => {
      resolveCopy = resolve;
    });
  await React.act(async () => click(getCopy()));
  const oldCopy = resolveCopy;
  await h.render(React.createElement(DictationErrorCard, { ...props, key: "new card" }));
  await React.act(async () => oldCopy(true));
  assert.equal(
    getCopy().textContent.trim(),
    "Copy to clipboard",
    "old results do not affect a new card"
  );
  const closeButton = findElement(h.container, (e) => e.getAttribute("aria-label") === "Close");
  assert.ok(closeButton);
  assert.match(closeButton.getAttribute("class") ?? "", /(?:^|\s)-start-2\b/);
  assert.match(closeButton.getAttribute("class") ?? "", /(?:^|\s)-top-2\b/);
  await React.act(async () => click(closeButton));
  assert.equal(closed, 1);
  await React.act(async () => click(getCopy()));
  await h.unmount();
  await React.act(async () => resolveCopy(true));
  await React.act(async () => t.mock.timers.tick(1801));
  assert.equal(h.container.textContent, "");
});

test("an icon-only action follows the labelled ones in the same row", async (t) => {
  const h = await setup(t);
  const { DictationErrorCard } = await h.vite.ssrLoadModule(
    "/components/dictation/DictationErrorCard.tsx"
  );
  const action = (label, extra = {}) => ({ label, onClick: () => {}, ...extra });
  const button = (label) =>
    findElement(h.container, (e) => e.tagName === "BUTTON" && e.textContent.trim() === label);

  await h.render(
    React.createElement(DictationErrorCard, {
      title: "Transcription failed",
      description: "Mistral rejected your API key.",
      actions: [
        action("Retry"),
        action("Copy details", { icon: "copy", iconOnly: true }),
        action("Open Settings"),
      ],
      onAction: (value) => value.onClick(),
    })
  );
  assert.deepEqual(
    button("Retry").parentNode.childNodes.map((node) => node.textContent.trim()),
    ["Retry", "Open Settings", "Copy details"]
  );
  assert.equal(button("Copy details").getAttribute("title"), "Copy details");
});

test("onSettled runs once when a toast goes, however it goes", async (t) => {
  const h = await setup(t);
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const settled = [];
  let timed;
  let dismissed;
  await React.act(async () => {
    timed = context.toast({
      title: "Timed",
      duration: 1000,
      onSettled: () => settled.push("timed"),
    });
    dismissed = context.toast({
      title: "Dismissed",
      duration: 0,
      onSettled: () => settled.push("dismissed"),
    });
  });
  assert.deepEqual(settled, []);

  await React.act(async () => context.dismiss(dismissed));
  assert.deepEqual(settled, ["dismissed"]);
  await React.act(async () => context.dismiss(dismissed));
  assert.deepEqual(settled, ["dismissed"], "a second dismiss during the exit changes nothing");

  await React.act(async () => t.mock.timers.tick(1000));
  assert.deepEqual(settled, ["dismissed", "timed"]);
  assert.ok(timed);
});

test("a standard toast with structured actions shows its description as text and the actions under it", async (t) => {
  const h = await setup(t);
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  let context;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  const clicks = [];
  await React.act(async () =>
    context.toast({
      title: "Failed to re-transcribe",
      description: "Groq rejected your API key.",
      variant: "destructive",
      duration: 0,
      actions: [
        { label: "Open Settings", onClick: () => clicks.push("settings") },
        {
          label: "Copy details",
          icon: "copy",
          iconOnly: true,
          dismissOnClick: false,
          feedback: { successLabel: "Copied", failureLabel: "Copy failed" },
          onClick: async () => {
            clicks.push("copy");
            return true;
          },
        },
      ],
    })
  );
  assert.ok(
    findElement(h.container, (e) => e.textContent === "Groq rejected your API key."),
    "description rendered"
  );
  assert.ok(
    !findElement(h.container, (e) => e.getAttribute("aria-label") === "Copy error"),
    "no raw-error copy box"
  );
  const buttons = (root) => {
    const found = [];
    (function walk(node) {
      if (node.tagName === "BUTTON") found.push(node);
      node.childNodes?.forEach(walk);
    })(root);
    return found;
  };
  const settings = buttons(h.container).find((b) => b.textContent.trim() === "Open Settings");
  const row = settings.parentNode;
  assert.deepEqual(
    buttons(row).map((b) => b.getAttribute("title") || b.textContent.trim()),
    ["Open Settings", "Copy details"]
  );
  const copyButton = buttons(row)[1];
  await React.act(async () => click(copyButton));
  assert.equal(copyButton.getAttribute("title"), "Copied");
  assert.equal(context.toastCount, 1, "Copy details keeps the toast open");
  await React.act(async () => click(settings));
  assert.deepEqual(clicks, ["copy", "settings"]);
  await React.act(() => new Promise((resolve) => setTimeout(resolve, 250)));
  assert.equal(context.toastCount, 0, "Open Settings dismisses the toast");
});

test("the real clipboard fallback card keeps Settings open and dismisses on Don't show again", async (t) => {
  const h = await setup(t);
  const previousObserver = globalThis.ResizeObserver;
  globalThis.window.screen = { availWidth: 1000, availHeight: 1000 };
  globalThis.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 0 });
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    if (previousObserver) globalThis.ResizeObserver = previousObserver;
    else delete globalThis.ResizeObserver;
  });
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  const { dismissPastePermissionNotice, isPastePermissionNoticeDismissed } =
    await h.vite.ssrLoadModule("/utils/permissions.ts");
  let context,
    settings = 0;
  function Probe() {
    context = useToast();
    return null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const copy = translations.hooks.audioRecording.pastePermission;
  await React.act(async () =>
    context.toast({
      title: copy.copiedTitle,
      description: copy.copiedDescription.replace("{{shortcut}}", "Cmd+V"),
      descriptionHotkey: "Cmd+V",
      presentation: "dictation-error",
      duration: 0,
      dismissible: true,
      actions: [
        {
          label: copy.openSettings,
          dismissOnClick: false,
          onClick: () => {
            settings += 1;
          },
        },
        { label: copy.dontShowAgain, onClick: dismissPastePermissionNotice },
      ],
    })
  );
  const button = (label) =>
    findElement(h.container, (e) => e.tagName === "BUTTON" && e.textContent.trim() === label);
  const card = findElement(h.container, (e) => e.tagName === "SECTION");
  assert.equal(card.getAttribute("role"), "status");
  assert.equal(card.getAttribute("aria-live"), "polite");
  const errorIcon = (root) =>
    findElement(root, (e) => /\btext-red-solid\b/.test(e.getAttribute("class") ?? ""));
  assert.equal(errorIcon(card), null, "a notice carries no error icon");
  assert.ok(findElement(h.container, (e) => e.getAttribute("data-toast-stack") !== null));
  assert.match(card.getAttribute("class"), /\bbg-surface-primary\b/);
  assert.ok(h.container.textContent.includes("Copied, not pasted"));
  assert.ok(button(copy.openSettings));
  await React.act(async () => click(button(copy.openSettings)));
  assert.equal(settings, 1);
  assert.equal(context.toastCount, 1);
  await React.act(async () => click(button(copy.dontShowAgain)));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(context.toastCount, 0);
  assert.equal(isPastePermissionNoticeDismissed(), true);

  await React.act(async () =>
    context.toast({
      title: "Allow automatic pasting",
      variant: "destructive",
      presentation: "dictation-error",
      duration: 0,
      actions: [],
    })
  );
  const errorCard = findElement(h.container, (e) => e.tagName === "SECTION");
  assert.equal(errorCard.getAttribute("role"), "alert");
  assert.ok(errorIcon(errorCard));
});
