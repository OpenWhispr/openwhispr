const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createSilentMicMonitor,
  SILENT_MIC_RMS_THRESHOLD,
  SILENT_MIC_WARNING_DELAY_MS,
} = require("../../src/helpers/silentMicMonitor.js");

test("warns after 5s of continuous near-zero finite RMS, including after speech", () => {
  const monitor = createSilentMicMonitor();
  assert.equal(monitor.sample(0, 0), false);
  assert.equal(monitor.sample(SILENT_MIC_RMS_THRESHOLD, 4999), false);
  assert.equal(monitor.sample(0.0005, SILENT_MIC_WARNING_DELAY_MS), true);
  assert.equal(monitor.sample(0.08, 5080), false);
  assert.equal(monitor.sample(0, 5160), false);
  assert.equal(monitor.sample(0, 10159), false);
  assert.equal(monitor.sample(0, 10160), true);
});

test("clears promptly on signal or session reset without leaking across sessions", () => {
  const monitor = createSilentMicMonitor();
  assert.equal(monitor.sample(0, 0), false);
  assert.equal(monitor.sample(0, 5000), true);
  assert.equal(monitor.sample(0.02, 5080), false);
  assert.equal(monitor.sample(0, 5160), false);
  assert.equal(monitor.sample(0, 10159), false);
  assert.equal(monitor.sample(0, 10160), true);
  assert.equal(monitor.reset(), false);
  assert.equal(monitor.isSilent(), false);
  assert.equal(monitor.sample(0, 10240), false);
  assert.equal(monitor.sample(0, 15239), false);
  assert.equal(monitor.sample(0, 15240), true);
});

test("handles fake-timer polling, null and non-finite samples cleanly", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let level = null;
  const monitor = createSilentMicMonitor({ intervalMs: 80 });
  const id = setInterval(() => monitor.sample(level), 80);
  t.after(() => clearInterval(id));
  const ticks = (count) => {
    for (let i = 0; i < count; i += 1) t.mock.timers.tick(80);
  };
  t.mock.timers.tick(6000);
  assert.equal(monitor.isSilent(), false);
  level = 0;
  ticks(63);
  assert.equal(monitor.isSilent(), false);
  ticks(1);
  assert.equal(monitor.isSilent(), true);
  for (const invalid of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, -0.01]) {
    level = invalid;
    t.mock.timers.tick(80);
    assert.equal(monitor.isSilent(), false);
    level = 0;
    ticks(64);
    assert.equal(monitor.isSilent(), true);
  }
});

test("a long gap between samples does not count as observed silence", () => {
  const monitor = createSilentMicMonitor({ intervalMs: 80 });
  assert.equal(monitor.sample(0, 0), false);
  assert.equal(monitor.sample(0, 15_000), false);
});
