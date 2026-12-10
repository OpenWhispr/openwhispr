const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveSourceContextIdentity,
  resolveInitialAnnotateTarget,
  recordContextTarget,
  summarizeStrokeAnnotations,
} = require("../../src/components/annotate/annotateContextMemory.ts");

const TARGETS = [
  { id: "previous", label: "Chrome", shortLabel: "Chrome", running: true },
  { id: "claude-code", label: "Claude Code", shortLabel: "Claude Code", running: true },
  { id: "cursor", label: "Cursor", shortLabel: "Cursor", running: true },
  { id: "antigravity", label: "Antigravity", shortLabel: "Antigravity", running: false },
  { id: "clipboard", label: "Copy Only", shortLabel: "Copy", running: true },
];

test("resolveSourceContextIdentity prefers urlHost, then bundleId, then appName", () => {
  assert.deepEqual(
    resolveSourceContextIdentity({
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      urlHost: "LocalHost",
    }),
    { key: "host:localhost", label: "localhost" }
  );
  assert.deepEqual(
    resolveSourceContextIdentity({
      appName: "Figma",
      bundleId: "com.figma.Desktop",
      urlHost: null,
    }),
    { key: "bundle:com.figma.desktop", label: "Figma" }
  );
  assert.deepEqual(
    resolveSourceContextIdentity({ appName: "Simulator", bundleId: null, urlHost: null }),
    { key: "app:simulator", label: "Simulator" }
  );
  assert.equal(resolveSourceContextIdentity(null), null);
});

test("resolveInitialAnnotateTarget honors per-site memory, pinned defaults, and closed-agent fallback", () => {
  // Per-site memory matches running agent and returns suggestion badge label.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Chrome", bundleId: "com.google.Chrome", urlHost: "localhost" },
      defaultTarget: "lastUsed",
      lastTargetId: "claude-code",
      targetByContext: { "host:localhost": "cursor" },
    }),
    { targetId: "cursor", suggestedLabel: "localhost" }
  );

  // Explicit pinned default takes precedence over per-site memory.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Chrome", bundleId: "com.google.Chrome", urlHost: "localhost" },
      defaultTarget: "claude-code",
      lastTargetId: "cursor",
      targetByContext: { "host:localhost": "cursor" },
    }),
    { targetId: "claude-code", suggestedLabel: null }
  );

  // Closed remembered agent falls back to running lastTargetId without stale suggestion.
  assert.deepEqual(
    resolveInitialAnnotateTarget({
      targets: TARGETS,
      sourceContext: { appName: "Figma", bundleId: "com.figma.Desktop", urlHost: null },
      defaultTarget: "lastUsed",
      lastTargetId: "cursor",
      targetByContext: { "bundle:com.figma.desktop": "antigravity" },
    }),
    { targetId: "cursor", suggestedLabel: null }
  );
});

test("recordContextTarget caps entries and moves updated key to most recent", () => {
  const updated = recordContextTarget(
    { "host:a.com": "cursor", "host:b.com": "claude", "host:c.com": "gemini" },
    "host:d.com",
    "grok",
    3
  );
  assert.deepEqual(Object.keys(updated), ["host:b.com", "host:c.com", "host:d.com"]);
  assert.equal(updated["host:d.com"], "grok");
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
