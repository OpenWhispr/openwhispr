const test = require("node:test");
const assert = require("node:assert/strict");
const GnomePortalHold = require("../../src/helpers/gnomePortalHold");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test(
  "evdev reports only unambiguous physical strokes across two keyboards",
  { skip: process.platform !== "linux" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gnome-portal-release-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binary = path.join(dir, "listener-test");
    execFileSync("cc", [
      "-Wall",
      "-Wextra",
      "-Werror",
      path.join(__dirname, "../native/linuxPortalRelease.c"),
      "-o",
      binary,
    ]);
    assert.equal(
      execFileSync(binary, { encoding: "utf8" }),
      "PORTAL_RELEASE 30 100\nPORTAL_RELEASE 4294967290 4294967315\n"
    );
  }
);

function setup() {
  const phases = [];
  const hold = new GnomePortalHold((_key, phase) => phases.push(phase));
  const base = Number(process.hrtime.bigint() / 1_000_000n) - 5000;
  return {
    phases,
    down: (time) => hold.activated((base + time) >>> 0),
    up: (time) => hold.deactivated((base + time) >>> 0),
    physical: (down, up) => hold.physicalRelease(base + down, base + up),
  };
}

test("the first modifier-first hold ends on its physical release, before any repeat", () => {
  for (const physicalFirst of [true, false]) {
    const { phases, down, up, physical } = setup();
    if (physicalFirst) physical(10, 260);
    down(10);
    if (!physicalFirst) physical(10, 260);
    up(260);
    assert.deepEqual(phases, ["down", "up"]);
  }
});

test("real key-first release wins and queued old repeats cannot reopen a released hold", () => {
  const { phases, down, up, physical } = setup();
  down(10);
  up(100);
  physical(10, 100);
  down(200);
  physical(200, 810);
  down(700);
  up(810);
  assert.deepEqual(phases, ["down", "up", "down", "up"]);
});

test("quiet repeats, changed repeat settings and another physical shortcut cannot end a hold", () => {
  const { phases, down, up, physical } = setup();
  down(10);
  down(510);
  physical(510, 600); // Another press coincided with an auto-repeat.
  physical(800, 900);
  assert.deepEqual(phases, ["down", "down"]);
  up(2600);
  assert.equal(phases.at(-1), "up");
});

test("a quick second hold survives the delayed first release even after queued repeat signals", () => {
  const { phases, down, physical } = setup();
  down(10);
  down(250);
  for (let time = 750; time < 4000; time += 30) down(time);
  physical(10, 200);
  assert.deepEqual(phases.slice(-2), ["up", "down"]);
  physical(250, 4000);
  assert.equal(phases.at(-1), "up");
  assert.equal(phases.filter((phase) => phase === "up").length, 2);
});

test("two complete physical strokes can precede both portal activations", () => {
  const { phases, down, physical } = setup();
  physical(10, 200);
  physical(250, 600);
  down(10);
  down(250);
  assert.deepEqual(phases, ["down", "up", "down", "up"]);
});

test("a genuine release is delivered if the portal activated before the observer started", () => {
  const { phases, up } = setup();
  up(30);
  assert.deepEqual(phases, ["up"]);
});

test("an unmatched GNOME binding stays on the portal even across multiple non-repeating holds", () => {
  const { phases, down, up, physical } = setup();
  physical(20, 100);
  down(30);
  up(800);
  down(850);
  physical(900, 1210);
  assert.deepEqual(phases, ["down", "up", "down"]);
  up(2200);
  assert.equal(phases.at(-1), "up");
});
