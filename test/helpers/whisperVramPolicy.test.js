const test = require("node:test");
const assert = require("node:assert/strict");
const {
  WHISPER_VRAM_DEFAULTS,
  decideWhisperVramAction,
  parseFreeVramMb,
} = require("../../src/helpers/whisperVramPolicy");

const running = { gpuServerRunning: true, unloaded: false, busy: false, now: 100_000 };
const unloaded = { gpuServerRunning: false, unloaded: true, busy: false, now: 100_000 };

test("a GPU server is unloaded when free VRAM drops under the minimum", () => {
  assert.deepEqual(decideWhisperVramAction({ ...running, freeMb: 900 }), {
    action: "unload",
    reason: "low-vram",
    roomSince: null,
  });
  assert.equal(decideWhisperVramAction({ ...running, freeMb: 1024 }).action, "none");
});

test("a busy server or one used moments ago stays loaded", () => {
  assert.equal(decideWhisperVramAction({ ...running, busy: true, freeMb: 100 }).action, "none");
  assert.equal(
    decideWhisperVramAction({ ...running, holdUntil: 100_001, freeMb: 100 }).action,
    "none"
  );
  assert.equal(
    decideWhisperVramAction({ ...running, holdUntil: 100_000, freeMb: 100 }).action,
    "unload"
  );
});

test("an unloaded model comes back after free VRAM stayed high for the reload period", () => {
  const first = decideWhisperVramAction({ ...unloaded, freeMb: 5000 });
  assert.deepEqual(first, { action: "none", roomSince: 100_000 });

  const early = decideWhisperVramAction({
    ...unloaded,
    now: 100_000 + WHISPER_VRAM_DEFAULTS.reloadAfterMs - 1,
    roomSince: first.roomSince,
    freeMb: 5000,
  });
  assert.equal(early.action, "none");

  const due = decideWhisperVramAction({
    ...unloaded,
    now: 100_000 + WHISPER_VRAM_DEFAULTS.reloadAfterMs,
    roomSince: first.roomSince,
    freeMb: 5000,
  });
  assert.deepEqual(due, { action: "reload", reason: "room-again", roomSince: null });
});

test("no reload while a dictation or transcription is under way", () => {
  const due = { ...unloaded, roomSince: 0, freeMb: 9000 };
  assert.deepEqual(decideWhisperVramAction({ ...due, busy: true }), {
    action: "none",
    roomSince: null,
  });
  assert.equal(decideWhisperVramAction(due).action, "reload");
});

test("a dip under the reload level starts the wait over", () => {
  const dip = decideWhisperVramAction({ ...unloaded, roomSince: 40_000, freeMb: 2000 });
  assert.deepEqual(dip, { action: "none", roomSince: null });
});

test("the reload level covers the model's own footprint, so it can't flap", () => {
  const big = { ...unloaded, footprintMb: 3000, roomSince: 0 };
  assert.equal(decideWhisperVramAction({ ...big, freeMb: 3500 }).action, "none");
  assert.equal(decideWhisperVramAction({ ...big, freeMb: 4024 }).action, "reload");
});

test("nothing happens without a server, a debt or a reading", () => {
  const idle = { gpuServerRunning: false, unloaded: false, busy: false, now: 1 };
  assert.equal(decideWhisperVramAction({ ...idle, freeMb: 100 }).action, "none");
  assert.deepEqual(decideWhisperVramAction({ ...unloaded, roomSince: 5, freeMb: NaN }), {
    action: "none",
    roomSince: 5,
  });
});

test("nvidia-smi lines parse to megabytes", () => {
  assert.equal(parseFreeVramMb("8243"), 8243);
  assert.equal(parseFreeVramMb(" 512 \r"), 512);
  assert.equal(parseFreeVramMb("[N/A]"), null);
  assert.equal(parseFreeVramMb(""), null);
});
