const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/annotateSettings.ts");

test("unknown delivery modes fall back to auto", async () => {
  const { normalizeAnnotateDeliveryMode, DEFAULT_ANNOTATE_DELIVERY_MODE } = await load();

  assert.equal(DEFAULT_ANNOTATE_DELIVERY_MODE, "auto");
  for (const mode of ["auto", "save-file", "clipboard"]) {
    assert.equal(normalizeAnnotateDeliveryMode(mode), mode);
  }
  for (const bad of ["", "Auto", "save_file", "paste", null, undefined, 1, {}, ["auto"]]) {
    assert.equal(normalizeAnnotateDeliveryMode(bad), "auto");
  }
});

test("retention snaps to an offered period and defaults to 7 days", async () => {
  const { snapAnnotateRetentionDays, DEFAULT_ANNOTATE_RETENTION_DAYS } = await load();

  assert.equal(DEFAULT_ANNOTATE_RETENTION_DAYS, 7);
  for (const days of [0, 1, 7, 30, 90]) {
    assert.equal(snapAnnotateRetentionDays(days), days);
    assert.equal(snapAnnotateRetentionDays(String(days)), days);
  }
  // A hand-edited value can neither delete early nor keep forever by accident.
  for (const bad of [2, 365, -1, 7.5, NaN, Infinity, "", " ", "abc", null, undefined, true, {}]) {
    assert.equal(snapAnnotateRetentionDays(bad), 7, `value ${String(bad)}`);
  }
});

test("every offered option has a literal settings message key", async () => {
  const { ANNOTATE_DELIVERY_OPTIONS, ANNOTATE_RETENTION_OPTIONS, ANNOTATE_RETENTION_CHOICES } =
    await load();

  assert.deepEqual(
    ANNOTATE_DELIVERY_OPTIONS.map((option) => option.value),
    ["auto", "save-file", "clipboard"]
  );
  assert.deepEqual(
    ANNOTATE_RETENTION_OPTIONS.map((option) => option.days),
    [...ANNOTATE_RETENTION_CHOICES]
  );
  for (const option of [...ANNOTATE_DELIVERY_OPTIONS, ...ANNOTATE_RETENTION_OPTIONS]) {
    assert.match(option.messageKey, /^settingsPage\.general\.annotateHotkey\./);
  }
});

test("the output edge cap is 2560 px", async () => {
  const { ANNOTATE_MAX_OUTPUT_EDGE_PX } = await load();
  assert.equal(ANNOTATE_MAX_OUTPUT_EDGE_PX, 2560);
});

// Main cannot import the renderer's .ts module, so it keeps CommonJS twins.
test("main-process twins match the renderer settings", async () => {
  const renderer = await load();
  const plan = require("../../src/helpers/annotateDeliveryPlan.js");
  const storage = require("../../src/helpers/annotateStorage.js");

  assert.deepEqual(plan.ANNOTATE_DELIVERY_MODES, [...renderer.ANNOTATE_DELIVERY_MODES]);
  assert.equal(plan.DEFAULT_ANNOTATE_DELIVERY_MODE, renderer.DEFAULT_ANNOTATE_DELIVERY_MODE);
  assert.deepEqual(storage.ANNOTATE_RETENTION_CHOICES, [...renderer.ANNOTATE_RETENTION_CHOICES]);
  assert.equal(storage.DEFAULT_ANNOTATE_RETENTION_DAYS, renderer.DEFAULT_ANNOTATE_RETENTION_DAYS);
  // Main refuses a submitted PNG whose declared edge is longer than the renderer makes.
  assert.equal(storage.ANNOTATE_MAX_OUTPUT_EDGE_PX, renderer.ANNOTATE_MAX_OUTPUT_EDGE_PX);
  for (const value of ["auto", "bad", 7, "30", "", null, 2]) {
    assert.equal(
      plan.normalizeAnnotateDeliveryMode(value),
      renderer.normalizeAnnotateDeliveryMode(value)
    );
    assert.equal(
      storage.snapAnnotateRetentionDays(value),
      renderer.snapAnnotateRetentionDays(value)
    );
  }
});
