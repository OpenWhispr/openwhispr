const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

// The annotate overlay mounted for real over happy-dom, with its voice take
// stood in for. happy-dom has no 2D canvas and no createImageBitmap, so both
// are stubbed: the test reads back what was drawn and what reached main.
const MOCKS = {
  "/useAgentVoice": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let status = "idle";
    globalThis.__voice = {
      events: [],
      set(next) { status = next; listeners.forEach((listener) => listener()); },
    };
    export function useAgentVoice(options) {
      globalThis.__voice.options = options;
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => status
      );
      return {
        status: current,
        opening: false,
        elapsed: 0,
        readLevel: () => 0,
        streamingOnlyProvider: globalThis.__voice.streamingOnlyProvider ?? false,
        start: async () => {
          globalThis.__voice.events.push("start");
          return globalThis.__voice.startResult ?? "started";
        },
        stop(intent) { globalThis.__voice.events.push("stop:" + intent); },
        cancel() { globalThis.__voice.events.push("cancel"); },
      };
    }
  `,
};

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function fakeContext(log) {
  const record =
    (name) =>
    (...args) =>
      log.push([name, ...args]);
  return {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    beginPath: record("beginPath"),
    moveTo: record("moveTo"),
    lineTo: record("lineTo"),
    arc: record("arc"),
    closePath: record("closePath"),
    stroke: record("stroke"),
    fill: record("fill"),
    strokeRect: record("strokeRect"),
    drawImage: (image, ...rest) => log.push(["drawImage", ...rest]),
    clearRect: record("clearRect"),
    save: record("save"),
    restore: record("restore"),
  };
}

// One Vite server for the file: transforming the overlay's module graph takes
// tens of seconds on a slow machine, so a server per test runs the file past
// its time limit. The component keeps no module state between mounts.
let AnnotateOverlay;
test.before(async (t) => {
  await installHappyDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-annotate-overlay-",
    mockModules: MOCKS,
  });
  ({ default: AnnotateOverlay } = await vite.ssrLoadModule(
    "/components/annotate/AnnotateOverlay.tsx"
  ));
});

async function mountOverlay(t, { streamingOnlyProvider = false } = {}) {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  const happyWindow = await installHappyDom(t);
  const main = { events: [], handlers: {}, submits: [], submitResult: { success: true } };
  const on = (name) => (callback) => {
    main.events.push(`listen:${name}`);
    main.handlers[name] = callback;
    return () => {
      if (main.handlers[name] === callback) delete main.handlers[name];
    };
  };
  happyWindow.electronAPI = {
    getPlatform: () => "win32",
    annotateOverlayReady: () => main.events.push("ready"),
    annotateOverlayPainted: () => main.events.push("painted"),
    annotateSetVoiceState: async (state) => {
      main.events.push(`voice:${state}`);
      return true;
    },
    annotateOverlayCancel: async () => {
      main.events.push("cancel");
      return true;
    },
    annotateOverlaySubmit: async (payload) => {
      main.submits.push(payload);
      return main.submitResult;
    },
    onAnnotateOverlayOpen: on("open"),
    onAnnotateOverlayHotkey: on("hotkey"),
    onAnnotateOverlayDismiss: on("dismiss"),
    onCancelHotkeyPressed: on("cancelHotkey"),
  };

  const drawn = [];
  const flattened = [];
  const canvasProto = happyWindow.HTMLCanvasElement.prototype;
  canvasProto.getContext = function getContext() {
    if (!this.__ctx) this.__ctx = fakeContext(this.isConnected ? drawn : flattened);
    return this.__ctx;
  };
  canvasProto.toBlob = function toBlob(callback, type) {
    flattened.push(["toBlob", type, this.width, this.height]);
    setTimeout(() => callback(new Blob([PNG_BYTES], { type })), 0);
  };
  const bitmaps = [];
  const savedCreateImageBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async (blob) => {
    const bitmap = {
      type: blob.type,
      closed: false,
      close() {
        this.closed = true;
      },
    };
    bitmaps.push(bitmap);
    return bitmap;
  };
  t.after(() => {
    if (savedCreateImageBitmap) globalThis.createImageBitmap = savedCreateImageBitmap;
    else delete globalThis.createImageBitmap;
  });

  // The mocked hook module set __voice as it loaded; reset it per test.
  globalThis.__voice.streamingOnlyProvider = streamingOnlyProvider;
  globalThis.__voice.events.length = 0;
  const { createRoot } = require("react-dom/client");
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.append(host);
  root = createRoot(host);
  await React.act(async () => root.render(React.createElement(AnnotateOverlay)));

  const wait = (ms) => React.act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  const open = async (sessionId = "s1") => {
    await React.act(async () =>
      main.handlers.open({
        sessionId,
        image: PNG_BYTES,
        imagePx: { width: 400, height: 200 },
        bounds: { x: 0, y: 0, width: 400, height: 200 },
        scaleFactor: 1,
      })
    );
    await wait(150);
  };
  const key = (name, init = {}) =>
    React.act(async () => {
      happyWindow.document.body.dispatchEvent(
        new happyWindow.KeyboardEvent("keydown", { key: name, bubbles: true, ...init })
      );
    });
  const button = (label) =>
    [...host.querySelectorAll("button")].find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label
    );
  return { happyWindow, host, main, drawn, flattened, bitmaps, wait, open, key, button };
}

test("ready is sent after every listener, and painted only once the screenshot is drawn", async (t) => {
  const h = await mountOverlay(t);
  const readyAt = h.main.events.indexOf("ready");
  assert.ok(readyAt > 0);
  for (const name of ["open", "hotkey", "dismiss", "cancelHotkey"]) {
    const at = h.main.events.indexOf(`listen:${name}`);
    assert.ok(at >= 0 && at < readyAt, `${name} is listened to before ready`);
  }
  assert.ok(!h.main.events.includes("painted"));

  await h.open();
  assert.equal(h.bitmaps.length, 1);
  assert.equal(h.bitmaps[0].type, "image/png");
  assert.ok(
    h.drawn.some(
      ([name, x, y, w, ht]) => name === "drawImage" && x === 0 && y === 0 && w === 400 && ht === 200
    ),
    "the screenshot is drawn at its device size"
  );
  assert.equal(h.main.events.filter((event) => event === "painted").length, 1);
  // The take starts once shown, through the overlay's own channel.
  assert.deepEqual(globalThis.__voice.events, ["start"]);
  assert.equal(typeof globalThis.__voice.options.reportVoiceState, "function");
  await globalThis.__voice.options.reportVoiceState("recording", "a1");
  assert.ok(h.main.events.includes("voice:recording"));
});

test("Esc cancels the take and the overlay without submitting", async (t) => {
  const h = await mountOverlay(t);
  await h.open();
  await h.key("Escape");
  assert.ok(globalThis.__voice.events.includes("cancel"));
  assert.ok(h.main.events.includes("cancel"));
  assert.equal(h.main.submits.length, 0);
});

test("the cancel hotkey cancels too", async (t) => {
  const h = await mountOverlay(t);
  await h.open();
  await React.act(async () => h.main.handlers.cancelHotkey());
  assert.ok(h.main.events.includes("cancel"));
  assert.equal(h.main.submits.length, 0);
});

test("Enter stops the take, flattens the drawing and submits it with the transcript", async (t) => {
  const h = await mountOverlay(t);
  await h.open();
  globalThis.__voice.set("recording");
  await React.act(async () => globalThis.__voice.options.onTranscript("look at this", "submit"));
  await h.key("Enter");
  assert.ok(globalThis.__voice.events.includes("stop:submit"));
  assert.equal(h.main.submits.length, 0, "delivery waits for the take to finish");

  await React.act(async () => globalThis.__voice.set("idle"));
  await h.wait(50);
  assert.equal(h.main.submits.length, 1);
  const [payload] = h.main.submits;
  assert.equal(payload.sessionId, "s1");
  assert.ok(payload.png instanceof Uint8Array);
  assert.deepEqual([...payload.png], [...PNG_BYTES]);
  assert.equal(payload.transcript, "look at this");
  assert.equal(payload.deliveryMode, "auto");
  assert.ok(h.flattened.some(([name]) => name === "drawImage"));
  assert.ok(h.flattened.some(([name, type]) => name === "toBlob" && type === "image/png"));
});

test("a second hotkey press submits once, however often finish is asked for", async (t) => {
  const h = await mountOverlay(t);
  await h.open();
  let release;
  h.main.submitResult = new Promise((resolve) => {
    release = resolve;
  });
  await React.act(async () => h.main.handlers.hotkey({ sessionId: "other" }));
  await h.wait(30);
  assert.equal(h.main.submits.length, 0, "another session's press is ignored");

  await React.act(async () => {
    h.main.handlers.hotkey({ sessionId: "s1" });
    h.main.handlers.hotkey({ sessionId: "s1" });
  });
  await h.key("Enter");
  await h.wait(50);
  assert.equal(h.main.submits.length, 1);
  release({ success: true, outcome: "pasted" });
  await h.wait(10);
  assert.equal(h.main.submits.length, 1);
});

test("tools are toggle buttons, and undo and redo follow the history", async (t) => {
  const h = await mountOverlay(t);
  await h.open();
  const pen = h.button("Pen");
  const rect = h.button("Rectangle");
  assert.equal(pen.getAttribute("aria-pressed"), "true");
  assert.equal(rect.getAttribute("aria-pressed"), "false");
  await h.key("r");
  assert.equal(h.button("Rectangle").getAttribute("aria-pressed"), "true");
  assert.equal(h.button("Pen").getAttribute("aria-pressed"), "false");
  assert.equal(h.button("Red").getAttribute("aria-pressed"), "true");
  await h.key("5");
  assert.equal(h.button("Blue").getAttribute("aria-pressed"), "true");

  assert.equal(h.button("Undo").disabled, true);
  assert.equal(h.button("Redo").disabled, true);

  const ink = h.host.querySelector(".annotate-ink");
  const pointer = (type, x, y) =>
    React.act(async () => {
      ink.dispatchEvent(
        new h.happyWindow.PointerEvent(type, {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: x,
          clientY: y,
        })
      );
    });
  await pointer("pointerdown", 10, 10);
  await pointer("pointermove", 60, 40);
  await pointer("pointerup", 60, 40);
  assert.equal(h.button("Undo").disabled, false);
  assert.ok(
    h.drawn.some(([name]) => name === "strokeRect"),
    "the rectangle is drawn live"
  );

  await React.act(async () => h.button("Undo").click());
  assert.equal(h.button("Undo").disabled, true);
  assert.equal(h.button("Redo").disabled, false);
  await h.key("z", { ctrlKey: true, shiftKey: true });
  assert.equal(h.button("Undo").disabled, false);
  assert.equal(h.button("Redo").disabled, true);
});

test("a streaming-only provider skips the take and says why", async (t) => {
  const h = await mountOverlay(t, { streamingOnlyProvider: true });
  await h.open();
  assert.deepEqual(globalThis.__voice.events, []);
  assert.match(h.host.textContent, /only supports live dictation/);
});
