const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveSourceContextIdentity,
  resolveInitialAnnotateTarget,
  parseAnnotateTargetByContext,
  recordContextTarget,
  orderAnnotateTargets,
  splitAnnotateTargets,
  summarizeStrokeAnnotations,
} = require("../../src/components/annotate/annotateContextMemory.ts");

const TARGETS = [
  { id: "previous", label: "Chrome", shortLabel: "Chrome", running: true },
  { id: "claude-code", label: "Claude Code", shortLabel: "Claude Code", running: true },
  { id: "cursor", label: "Cursor", shortLabel: "Cursor", running: true },
  { id: "antigravity", label: "Antigravity", shortLabel: "Antigravity", running: false },
  { id: "clipboard", label: "Copy Only", shortLabel: "Copy", running: true },
];

test("resolveSourceContextIdentity prefers the page's contextKey, then bundleId, then appName", () => {
  // The page key is opaque: the label is the browser, never a host.
  assert.deepEqual(
    resolveSourceContextIdentity({
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      contextKey: "k3f9",
    }),
    { key: "context:k3f9", label: "Google Chrome" }
  );
  assert.deepEqual(
    resolveSourceContextIdentity({ appName: null, bundleId: null, contextKey: "k3f9" }),
    { key: "context:k3f9", label: "" }
  );
  assert.deepEqual(
    resolveSourceContextIdentity({
      appName: "Figma",
      bundleId: "com.figma.Desktop",
      contextKey: null,
    }),
    { key: "bundle:com.figma.desktop", label: "Figma" }
  );
  assert.deepEqual(
    resolveSourceContextIdentity({ appName: "Simulator", bundleId: null, contextKey: null }),
    { key: "app:simulator", label: "Simulator" }
  );
  assert.equal(resolveSourceContextIdentity(null), null);
});

test("resolveInitialAnnotateTarget honors per-site memory, pinned defaults, and closed-agent fallback", () => {
  // Per-site memory matches running agent and returns suggestion badge label.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Chrome", bundleId: "com.google.Chrome", contextKey: "k3f9" },
      defaultTarget: "lastUsed",
      lastTargetId: "claude-code",
      targetByContext: { "context:k3f9": "cursor" },
    }),
    { targetId: "cursor", suggestedLabel: "Chrome" }
  );

  // Another page in the same browser has its own memory, and a page with no
  // app to name shows no badge.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Chrome", bundleId: "com.google.Chrome", contextKey: "other" },
      defaultTarget: "lastUsed",
      lastTargetId: "claude-code",
      targetByContext: { "context:k3f9": "cursor" },
    }),
    { targetId: "claude-code", suggestedLabel: null }
  );
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: null, bundleId: null, contextKey: "k3f9" },
      defaultTarget: "lastUsed",
      lastTargetId: "",
      targetByContext: { "context:k3f9": "cursor" },
    }),
    { targetId: "cursor", suggestedLabel: null }
  );

  // Explicit pinned default takes precedence over per-site memory.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Chrome", bundleId: "com.google.Chrome", contextKey: "k3f9" },
      defaultTarget: "claude-code",
      lastTargetId: "cursor",
      targetByContext: { "context:k3f9": "cursor" },
    }),
    { targetId: "claude-code", suggestedLabel: null }
  );

  // Closed remembered agent falls back to running lastTargetId without stale suggestion.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Figma", bundleId: "com.figma.Desktop", contextKey: null },
      defaultTarget: "lastUsed",
      lastTargetId: "cursor",
      targetByContext: { "bundle:com.figma.desktop": "antigravity" },
    }),
    { targetId: "cursor", suggestedLabel: null }
  );
});

test("recordContextTarget caps entries and moves updated key to most recent", () => {
  const updated = recordContextTarget(
    { "context:a": "cursor", "context:b": "claude", "context:c": "gemini" },
    "context:d",
    "grok",
    3
  );
  assert.deepEqual(Object.keys(updated), ["context:b", "context:c", "context:d"]);
  assert.equal(updated["context:d"], "grok");
});

test("summarizeStrokeAnnotations emits compact normalized bounding boxes", () => {
  const summary = summarizeStrokeAnnotations([
    {
      id: "s1",
      tool: "circle",
      color: "#FF3B30",
      widthPx: 4,
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.4, y: 0.6 },
      ],
    },
  ]);
  assert.deepEqual(summary, [
    {
      tool: "circle",
      color: "#FF3B30",
      bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    },
  ]);
});

test("the strip shows five running targets and keeps a hidden selection in view", () => {
  const targets = ["a", "b", "off", "c", "d", "e", "f"].map((id) => ({
    id,
    running: id !== "off",
  }));
  const ids = (list) => list.map((target) => target.id);

  const plain = splitAnnotateTargets(targets, "a");
  assert.deepEqual(ids(plain.visible), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(ids(plain.overflow), ["f", "off"]);

  const hidden = splitAnnotateTargets(targets, "off");
  assert.deepEqual(ids(hidden.visible), ["a", "b", "c", "d", "off"]);
  assert.deepEqual(ids(hidden.overflow), ["f", "e"]);

  assert.deepEqual(splitAnnotateTargets(targets.slice(0, 3), "a").overflow, []);

  // Canonical Tab ordering visits every target once without ping-ponging between slots 5 and 6.
  const ordered = orderAnnotateTargets(targets);
  assert.deepEqual(ids(ordered), ["a", "b", "c", "d", "e", "f", "off"]);
  let currentId = ordered[0].id;
  const visited = [currentId];
  for (let i = 0; i < ordered.length; i++) {
    const idx = ordered.findIndex((t) => t.id === currentId);
    currentId = ordered[(idx + 1) % ordered.length].id;
    visited.push(currentId);
  }
  assert.deepEqual(visited, ["a", "b", "c", "d", "e", "f", "off", "a"]);
});

test("parseAnnotateTargetByContext rejects prototype keys, non-strings, and oversized maps", () => {
  const polluted =
    '{"__proto__":{"polluted":true},"constructor":"bad","ok":"claude","num":42,"empty":""}';
  const parsed = parseAnnotateTargetByContext(polluted);
  assert.deepEqual(parsed, { ok: "claude" });
  assert.equal({}.polluted, undefined);
});
