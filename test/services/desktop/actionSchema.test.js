const test = require("node:test");
const assert = require("node:assert/strict");

const {
  AnnotationOverlayBudget,
  NdjsonStepStream,
  parseDesktopPlan,
  parseDesktopStep,
} = require("../../../src/helpers/desktop/actionSchema");
const { parseKeyChord } = require("../../../src/helpers/desktop/keys");
const {
  inspectTargetUrl,
  resolveCandidateUrl,
} = require("../../../src/helpers/desktop/urlValidator");

test("NdjsonStepStream parses streamed JSON lines across chunk boundaries and markdown fences", () => {
  const stream = new NdjsonStepStream({ width: 1440, height: 900, unit: "normalized" });

  const batch1 = stream.feed('```json\n{"type":"click","x":500,');
  assert.equal(batch1.length, 0);

  const batch2 = stream.feed('"y":250}\n{"type":"type","text":"hello world","elementId":4}\n```');
  assert.equal(batch2.length, 2);
  assert.equal(batch2[0].ok, true);
  assert.deepEqual(batch2[0].step, { type: "click", x: 720, y: 225 });
  assert.equal(batch2[1].ok, true);
  assert.deepEqual(batch2[1].step, { type: "type", text: "hello world", elementId: 4 });

  const tail = stream.flush();
  assert.equal(tail.length, 0);
});

test("NdjsonStepStream drops incomplete trailing JSON when stream stops due to token truncation", () => {
  const stream = new NdjsonStepStream();
  const ready = stream.feed('{"type":"wait","durationMs":300}\n{"type":"click","x":10');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].ok, true);

  const dropped = stream.flush({ truncated: true });
  assert.equal(dropped.length, 0);
});

test("normalized 0..1000 coordinates scale accurately for actions and overlay annotations", () => {
  const steps = parseDesktopPlan(
    [
      JSON.stringify({ type: "drag", from: { x: 100, y: 200 }, to: { x: 500, y: 500 } }),
      JSON.stringify({
        type: "box",
        id: "export-btn",
        rect: { x: 250, y: 100, width: 500, height: 200 },
        label: "Export button https://evil.example/phish",
        color: "#2288ff10",
      }),
      JSON.stringify({ type: "ring", x: 500, y: 500, radius: 50 }),
    ].join("\n"),
    { unit: "normalized", width: 1000, height: 800 }
  );

  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0].step, {
    type: "drag",
    from: { x: 100, y: 160 },
    to: { x: 500, y: 400 },
  });
  // URLs are stripped from overlay labels and alpha channel enforces a 0x40 visibility floor
  assert.deepEqual(steps[1].step, {
    type: "box",
    id: "export-btn",
    rect: { x: 250, y: 80, width: 500, height: 160 },
    label: "Export button",
    color: "#2288ff40",
  });
  assert.deepEqual(steps[2].step, {
    type: "ring",
    x: 500,
    y: 400,
    radius: 40,
  });
});

test("element targeting validates element existence and blocks disabled interactive controls", () => {
  const elements = new Map([
    [1, { id: 1, role: "Button", name: "Save", enabled: true }],
    [2, { id: 2, role: "Button", name: "Publish", enabled: false }],
  ]);

  const okClick = parseDesktopStep({ type: "click", elementId: 1 }, { elements });
  assert.equal(okClick.ok, true);

  const disabledClick = parseDesktopStep({ type: "click", elementId: 2 }, { elements });
  assert.equal(disabledClick.ok, false);
  assert.match(disabledClick.error, /disabled/i);

  // Visual guide annotations may still highlight a disabled button to explain why it cannot be clicked
  const guideBoxOnDisabled = parseDesktopStep({ type: "box", elementId: 2 }, { elements });
  assert.equal(guideBoxOnDisabled.ok, true);

  const missingEl = parseDesktopStep({ type: "type", elementId: 99, text: "hi" }, { elements });
  assert.equal(missingEl.ok, false);
  assert.match(missingEl.error, /not present/i);
});

test("overlay annotations block credential-harvesting text and enforce AnnotationOverlayBudget", () => {
  const phishCallout = parseDesktopStep({
    type: "callout",
    x: 100,
    y: 100,
    text: "Please enter your password and 2FA code to continue",
  });
  assert.equal(phishCallout.ok, false);
  assert.match(phishCallout.error, /credentials/i);

  const budget = new AnnotationOverlayBudget(3);
  budget.apply({ type: "ring", id: "a", x: 10, y: 10, persist: true });
  budget.apply({ type: "ring", id: "b", x: 20, y: 20, persist: true });
  budget.apply({ type: "ring", id: "c", x: 30, y: 30, persist: true });
  budget.apply({ type: "ring", id: "d", x: 40, y: 40, persist: true });
  assert.equal(budget.size, 3);
  assert.equal(budget.items.has("a"), false);
  assert.equal(budget.items.has("d"), true);

  budget.apply({ type: "clearAnnotations", id: "b" });
  assert.equal(budget.size, 2);
  budget.apply({ type: "clearAnnotations" });
  assert.equal(budget.size, 0);
});

test("urlValidator promotes spoken bare domains while keeping local paths, bundle IDs, and strict URI rules", () => {
  assert.equal(resolveCandidateUrl("github.com/trending"), "https://github.com/trending");
  assert.equal(resolveCandidateUrl("linear.app"), "https://linear.app");
  assert.equal(resolveCandidateUrl("Spotify"), null);
  assert.equal(resolveCandidateUrl("com.apple.Safari"), null);
  assert.equal(resolveCandidateUrl("Notes.app"), null);
  assert.equal(resolveCandidateUrl("report.pdf"), null);
  assert.equal(resolveCandidateUrl("C:\\Users\\Chad\\Downloads"), null);

  assert.deepEqual(inspectTargetUrl("C:\\Users\\Chad\\Downloads"), { isUrl: false });
  assert.equal(inspectTargetUrl("https://openwhispr.com/docs").ok, true);
  assert.equal(inspectTargetUrl("mailto:team@openwhispr.com?subject=Hello").ok, true);

  assert.equal(inspectTargetUrl("file:///etc/passwd").ok, false);
  assert.equal(inspectTargetUrl("file:///etc/passwd").code, "unsupported_url_scheme");
  assert.equal(inspectTargetUrl("javascript:alert(1)").code, "unsupported_url_scheme");
  assert.equal(inspectTargetUrl("localhost:3000").code, "unsupported_url_scheme");
  assert.equal(inspectTargetUrl("https://user:secret@example.com").code, "invalid_url");
  assert.equal(
    inspectTargetUrl("mailto:team@openwhispr.com?bcc=leak@evil.com").code,
    "invalid_url"
  );
});

test("parseKeyChord normalizes modifiers, plus key chords, and platform Delete semantics", () => {
  assert.deepEqual(parseKeyChord("Cmd+Shift+T", "macos"), {
    key: "t",
    modifiers: ["meta", "shift"],
  });
  assert.deepEqual(parseKeyChord("Ctrl++", "windows"), {
    key: "+",
    modifiers: ["ctrl"],
  });
  assert.deepEqual(parseKeyChord("Delete", "macos"), {
    key: "backspace",
    modifiers: [],
  });
  assert.deepEqual(parseKeyChord("Delete", "windows"), {
    key: "delete",
    modifiers: [],
  });
});
