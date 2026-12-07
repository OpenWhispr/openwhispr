const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Annotate (#3634) delivery: the plan's steps run in a fixed order (save,
// paste image, paste text, copy), and every failure maps to a reason the UI
// translates, never clipboard.js's English messages.
const logs = [];
const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "./debugLogger") {
    return {
      warn: (message, meta, category) => logs.push({ message, meta, category }),
      debug() {},
      info() {},
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { deliverAnnotation } = require("../../src/helpers/annotateDelivery");
const { planAnnotateDelivery } = require("../../src/helpers/annotateDeliveryPlan");
Module._load = originalLoad;

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const FOLDER = "/tmp/My Annotations";
const SAVED = "/tmp/My Annotations/openwhispr-annotation-20261207-101500-0a1b2c3d.png";

function fakeClipboard(calls, overrides = {}) {
  return {
    pasteImage: async (png, options) => {
      calls.push(["pasteImage", png === PNG, options]);
      return { pasted: true };
    },
    pasteText: async (text, options) => {
      calls.push(["pasteText", text, options]);
      return { pasted: true, restoreComplete: Promise.resolve() };
    },
    copyImageAndText: async (png, text) => {
      calls.push(["copyImageAndText", png === PNG, text]);
      return { copied: true };
    },
    ...overrides,
  };
}

function deliver(
  { mode, isTerminal = false, transcript = "look here", platform = "darwin" },
  o = {}
) {
  const calls = [];
  const plan = planAnnotateDelivery({ mode, isTerminal, transcript, platform });
  const run = deliverAnnotation({
    plan,
    png: PNG,
    folder: FOLDER,
    targetWindow: o.targetWindow ?? null,
    clipboardManager: fakeClipboard(calls, o.clipboard),
    platform,
    saveAnnotationPng:
      o.save ??
      ((png, { folder }) => {
        calls.push(["save", png === PNG, folder]);
        return { path: SAVED };
      }),
  });
  return { calls, run };
}

test("auto in a GUI app pastes the image, then the transcript", async () => {
  const { calls, run } = deliver({ mode: "auto" }, { targetWindow: "0x1a2b" });
  assert.deepEqual(await run, { success: true, outcome: "pasted" });
  assert.deepEqual(calls, [
    ["pasteImage", true, { targetWindow: "0x1a2b" }],
    ["pasteText", "look here", { targetWindow: "0x1a2b", silentAccessibilityCheck: true }],
  ]);
});

test("auto with nothing said pastes only the image", async () => {
  const { calls, run } = deliver({ mode: "auto", transcript: "  " });
  assert.equal((await run).outcome, "pasted");
  assert.deepEqual(
    calls.map(([step]) => step),
    ["pasteImage"]
  );
});

for (const [label, input] of [
  ["a terminal", { mode: "auto", isTerminal: true }],
  ["Linux", { mode: "auto", platform: "linux" }],
]) {
  test(`auto in ${label} saves a file and pastes its quoted path`, async () => {
    const { calls, run } = deliver(input);
    assert.deepEqual(await run, {
      success: true,
      outcome: "saved",
      path: SAVED,
      fellBackToFile: true,
    });
    assert.deepEqual(calls, [
      ["save", true, FOLDER],
      ["pasteText", `'${SAVED}' look here`, { targetWindow: null, silentAccessibilityCheck: true }],
    ]);
  });
}

test("save-file saves, then pastes the path text, and never pastes an image", async () => {
  const { calls, run } = deliver({ mode: "save-file" });
  assert.deepEqual(await run, { success: true, outcome: "saved", path: SAVED });
  assert.deepEqual(
    calls.map(([step]) => step),
    ["save", "pasteText"]
  );
});

test("clipboard copies image and text and sends no keystroke", async () => {
  const { calls, run } = deliver({ mode: "clipboard" });
  assert.deepEqual(await run, { success: true, outcome: "copied" });
  assert.deepEqual(calls, [["copyImageAndText", true, "look here"]]);
});

test("a failed save stops before any clipboard step", async () => {
  const { calls, run } = deliver(
    { mode: "save-file" },
    {
      save: () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/secret/path'"), {
          code: "EACCES",
        });
      },
    }
  );
  assert.deepEqual(await run, { success: false, outcome: "failed", reason: "save-failed" });
  assert.deepEqual(calls, []);
  // Only the error code is logged, never the path in its message.
  assert.ok(!JSON.stringify(logs).includes("/secret/path"));
});

for (const [label, clipboard, reason] of [
  [
    "a missing accessibility grant on the image paste",
    { pasteImage: async () => ({ pasted: false, reason: "accessibility-missing" }) },
    "accessibility",
  ],
  [
    "a failed image paste",
    { pasteImage: async () => ({ pasted: false, reason: "paste-failed" }) },
    "paste-failed",
  ],
  [
    "a thrown image paste",
    {
      pasteImage: async () => {
        throw new Error("boom");
      },
    },
    "paste-failed",
  ],
  [
    "a text paste refused for accessibility",
    {
      pasteText: async () => {
        throw Object.assign(new Error("Accessibility permissions required ... Cmd+V."), {
          code: "ACCESSIBILITY_PERMISSION_REQUIRED",
        });
      },
    },
    "accessibility",
  ],
  [
    "a text paste that throws English",
    {
      pasteText: async () => {
        throw new Error("Paste failed (code 1). Text is copied to clipboard");
      },
    },
    "paste-failed",
  ],
  [
    "a text paste left unpasted",
    { pasteText: async () => ({ pasted: false, reason: "wl-copy-missing" }) },
    "paste-failed",
  ],
]) {
  test(`${label} maps to ${reason}`, async () => {
    const { calls, run } = deliver({ mode: "auto" }, { clipboard });
    const result = await run;
    assert.deepEqual(result, { success: false, outcome: "failed", reason });
    assert.ok(!calls.some(([step]) => step === "copyImageAndText"));
  });
}

test("a failed image paste does not go on to paste the transcript", async () => {
  const { calls, run } = deliver(
    { mode: "auto" },
    { clipboard: { pasteImage: async () => ({ pasted: false, reason: "paste-failed" }) } }
  );
  await run;
  assert.deepEqual(calls, []);
});

test("a path paste that fails still reports the saved file", async () => {
  const { run } = deliver(
    { mode: "save-file" },
    { clipboard: { pasteText: async () => ({ pasted: false, reason: "accessibility-missing" }) } }
  );
  assert.deepEqual(await run, {
    success: false,
    outcome: "failed",
    reason: "accessibility",
    path: SAVED,
  });
});

test("a failed copy maps to paste-failed", async () => {
  const { run } = deliver(
    { mode: "clipboard" },
    { clipboard: { copyImageAndText: async () => ({ copied: false }) } }
  );
  assert.deepEqual(await run, { success: false, outcome: "failed", reason: "paste-failed" });
});

test("failures log the mode and reason only, never the transcript", async () => {
  logs.length = 0;
  const { run } = deliver(
    { mode: "auto", transcript: "my private words" },
    { clipboard: { pasteImage: async () => ({ pasted: false, reason: "paste-failed" }) } }
  );
  await run;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].category, "annotate");
  assert.deepEqual(logs[0].meta, { mode: "auto", reason: "paste-failed", saved: false });
});
