const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("hotkey inputs keep native listeners, validation, capture variants and rollback ownership", async (t) => {
  const { Window } = await import("happy-dom");
  const dom = new Window();
  const originalDocument = globalThis.document;
  const originalAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    globalThis.document = originalDocument;
    globalThis.IS_REACT_ACT_ENVIRONMENT = originalAct;
    delete globalThis.__capturePlatform;
    delete globalThis.__hotkeyRows;
    await dom.happyDOM.close();
  });
  installBrowserGlobals(t);
  globalThis.window = dom;
  globalThis.document = dom.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const listening = [];
  const native = new Map();
  let registrations = 0;
  const subscribe = (name, callback) => {
    registrations++;
    native.set(name, callback);
    return () => native.delete(name);
  };
  dom.electronAPI = {
    setHotkeyListeningMode: async (enabled) => listening.push(enabled),
    onGlobeKeyPressed: (callback) => subscribe("down", callback),
    onGlobeKeyReleased: (callback) => subscribe("up", callback),
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-hotkey-inputs-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t});`,
      "/utils/platform": `export const getPlatform = () => globalThis.__capturePlatform; export const getCachedPlatform = getPlatform;`,
      "./HotkeyInput": `export function HotkeyInput(props) {
        globalThis.__hotkeyRows.push(props);
        return null;
      }`,
      "../icons": `export const Plus = () => null; export const Trash2 = () => null; export const AlertTriangle = () => null;`,
    },
  });
  const { HotkeyInput } = await vite.ssrLoadModule("/components/ui/HotkeyInput.tsx");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  for (const platform of ["win32", "linux", "darwin"]) {
    await t.test(`${platform}`, async () => {
      globalThis.__capturePlatform = platform;
      const values = [];
      const errors = [];
      const props = {
        value: "F7",
        variant: "default",
        onChange: (value) => values.push(value),
        onValidationError: (error) => errors.push(error),
        validate: () => null,
      };
      root = createRoot(container);
      const render = (extra = {}) =>
        React.act(async () =>
          root.render(React.createElement(HotkeyInput, { ...props, ...extra }))
        );
      await render();
      const surface = () => container.querySelector('[role="button"]');
      const focus = () => React.act(async () => surface().focus());
      const key = (type, init) =>
        React.act(async () =>
          surface().dispatchEvent(new dom.KeyboardEvent(type, { bubbles: true, ...init }))
        );
      await focus();
      const before = registrations;
      await key("keydown", { key: "Control", code: "ControlRight", ctrlKey: true });
      assert.equal(registrations, before, "modifier renders do not reconnect native listeners");
      await key("keyup", { key: "Control", code: "ControlRight" });
      assert.equal(values.at(-1), "RightControl");
      await focus();
      await key("keydown", { key: "F8", code: "F8", ctrlKey: true, shiftKey: true });
      assert.equal(values.at(-1), "Control+Shift+F8");
      await focus();
      await key("keydown", {
        key: "A",
        code: "KeyQ",
        keyCode: 65,
        ctrlKey: true,
        shiftKey: true,
      });
      assert.equal(values.at(-1), platform === "linux" ? "Control+Shift+Q" : "Control+Shift+A");
      if (platform !== "darwin") {
        const altGr = { key: "AltGraph", code: "AltRight" };
        // Windows reports AltGr as its own modifier, never as Ctrl or Alt, after a
        // Left Control it adds itself. Linux sends AltGr alone.
        const pressAltGr = async (repeat = false) => {
          if (platform === "win32") {
            await key("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, repeat });
          }
          await key("keydown", { ...altGr, modifierAltGraph: true, repeat });
        };
        const captureAltGr = async (run) => {
          await focus();
          const count = values.length;
          await run();
          return values.slice(count);
        };

        assert.deepEqual(
          await captureAltGr(async () => {
            await pressAltGr();
            await pressAltGr(true);
            if (platform === "win32") {
              await key("keyup", { key: "Control", code: "ControlLeft" });
            }
            await key("keyup", altGr);
          }),
          ["RightAlt"]
        );

        const chordErrors = errors.length;
        assert.deepEqual(
          await captureAltGr(async () => {
            await pressAltGr();
            await key("keydown", {
              key: "€",
              code: "KeyE",
              keyCode: 69,
              modifierAltGraph: true,
            });
            await key("keydown", {
              key: "j",
              code: "KeyJ",
              keyCode: 74,
              modifierAltGraph: true,
            });
            await key("keyup", altGr);
          }),
          [],
          "AltGr plus a key is refused for as long as AltGr is held"
        );
        assert.deepEqual(errors.slice(chordErrors).filter(Boolean), [
          "hotkeyInput.altGrNeedsNoOtherKey",
          "hotkeyInput.altGrNeedsNoOtherKey",
        ]);
        assert.deepEqual(
          await captureAltGr(() =>
            key("keydown", { key: "j", code: "KeyJ", keyCode: 74, ctrlKey: true })
          ),
          ["Control+J"],
          "releasing AltGr allows the next chord"
        );

        // AltGr + Shift needs the hold threshold, and never gains the added Control.
        const held = [];
        await render({ onHeldModifiersChange: (value) => held.push(value) });
        await focus();
        await pressAltGr();
        held.length = 0;
        await pressAltGr(true);
        assert.deepEqual(held, [], "holding AltGr leaves the shown keys alone");
        await key("keydown", {
          key: "Shift",
          code: "ShiftLeft",
          shiftKey: true,
          modifierAltGraph: true,
        });
        assert.doesNotMatch(held.at(-1), /Control/);
        assert.match(held.at(-1), /Alt.*Shift/);
        await React.act(async () => surface().blur());

        // A Control the user holds stays: Right Control on Windows, either on Linux.
        await focus();
        await key("keydown", {
          key: "Control",
          code: platform === "win32" ? "ControlRight" : "ControlLeft",
          ctrlKey: true,
        });
        await pressAltGr();
        assert.match(held.at(-1), /Control.*Alt/);
        await React.act(async () => surface().blur());
        await render();
      }
      await focus();
      await key("keydown", { key: "Super", code: "MetaLeft", metaKey: false });
      await key("keydown", { key: "<", code: "IntlBackslash", keyCode: 226 });
      assert.equal(values.at(-1), platform === "darwin" ? "Command+<" : "Super+<");
      await render({ validate: () => "blocked" });
      await focus();
      const count = values.length;
      await key("keydown", { key: "F9", code: "F9" });
      assert.equal(values.length, count);
      assert.equal(errors.at(-1), "blocked");
      await render({ disabled: true });
      await key("keydown", { key: "F10", code: "F10" });
      assert.equal(values.length, count);
      await render();
      await focus();
      await React.act(async () =>
        surface().dispatchEvent(new dom.MouseEvent("mousedown", { button: 3, bubbles: true }))
      );
      assert.equal(values.at(-1), "MouseButton4");
      if (platform === "darwin") {
        await focus();
        await React.act(async () => native.get("down")());
        await React.act(async () => native.get("up")());
        assert.equal(values.at(-1), "GLOBE");
      }
      await render({ value: "F7" });
      assert.equal(container.textContent.includes("hotkeyInput.linuxPrintScreenWarning"), false);
      await focus();
      await key("keydown", { key: "PrintScreen", code: "PrintScreen" });
      assert.equal(values.at(-1), "PrintScreen");
      assert.equal(errors.at(-1), null);
      await render({ value: "PrintScreen" });
      assert.equal(
        container.textContent.includes("hotkeyInput.linuxPrintScreenWarning"),
        platform === "linux"
      );
      await render({ value: "PrintScreen", variant: "hero" });
      assert.equal(
        container.textContent.includes("hotkeyInput.linuxPrintScreenWarning"),
        platform === "linux"
      );
      await React.act(async () => root.unmount());
      root = null;
      assert.equal(native.size, 0);
      assert.equal(listening.at(-1), false);
    });
  }

  // HotkeyListInput's mocked props capture is reused; the folded rollback test needs no events.
  await t.test("optimistic list rows roll back on failure and adopt external changes", async () => {
    const { HotkeyListInput } = await vite.ssrLoadModule("/components/ui/HotkeyListInput.tsx");
    globalThis.__hotkeyRows = [];
    let settle;
    const onChange = () => new Promise((resolve) => (settle = resolve));
    let value = "F8";
    const listContainer = dom.document.createElement("div");
    dom.document.body.appendChild(listContainer);
    root = createRoot(listContainer);
    const renderList = async () => {
      globalThis.__hotkeyRows.length = 0;
      await React.act(async () =>
        root.render(React.createElement(HotkeyListInput, { value, onChange, onClear: onChange }))
      );
    };
    const row = () => globalThis.__hotkeyRows.at(-1);
    await renderList();
    assert.equal(row().value, "F8");
    await React.act(async () => row().onChange("F9"));
    assert.equal(row().value, "F9");
    await React.act(async () => settle(false));
    assert.equal(row().value, "F8");

    await React.act(async () => row().onClear());
    assert.equal(row().value, "");
    await React.act(async () => settle(false));
    assert.equal(row().value, "F8");

    await React.act(async () => row().onChange("F9"));
    value = "F10";
    await renderList();
    await React.act(async () => settle(false));
    assert.equal(row().value, "F10");
  });
});
