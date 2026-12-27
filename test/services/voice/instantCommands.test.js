const test = require("node:test");
const assert = require("node:assert/strict");

const {
  InstantActionError,
  ScrollRepeatState,
  buildInstantSteps,
  isVoiceStopCommand,
  mapCursorToFrame,
  matchInstantVoiceCommand,
} = require("../../../src/helpers/desktop/instantCommands");

test("matches bare spoken domains with trailing dictation period as https URLs while keeping app names local", () => {
  assert.deepEqual(matchInstantVoiceCommand("Open github.com."), {
    kind: "open",
    target: "https://github.com",
  });
  assert.deepEqual(matchInstantVoiceCommand("open Calculator."), {
    kind: "open",
    target: "Calculator",
  });
  assert.deepEqual(matchInstantVoiceCommand("launch Visual Studio Code"), {
    kind: "open",
    target: "Visual Studio Code",
  });
  // Compound tasks pass through to the AI assistant
  assert.equal(matchInstantVoiceCommand("Open Chrome and check my calendar"), null);
});

test("gates browser tab shortcuts on known browsers while keeping undo/zoom universal", () => {
  assert.equal(
    matchInstantVoiceCommand("new tab", { platform: "macos", activeApp: "Notes" }),
    null
  );
  assert.deepEqual(
    matchInstantVoiceCommand("new tab", { platform: "macos", activeApp: "Google Chrome" }),
    { kind: "key", key: "t", modifiers: ["meta"] }
  );
  assert.deepEqual(
    matchInstantVoiceCommand("go back", { platform: "windows", activeApp: "Microsoft Edge" }),
    { kind: "key", key: "left", modifiers: ["alt"] }
  );
  assert.deepEqual(
    matchInstantVoiceCommand("undo", { platform: "windows", activeApp: "Notepad" }),
    { kind: "key", key: "z", modifiers: ["ctrl"] }
  );
});

test("scroll, page scroll, and 15-second ScrollRepeatState build structured JSON scroll steps", () => {
  const memory = new ScrollRepeatState();
  const down = matchInstantVoiceCommand("scroll down three", { platform: "macos" });
  assert.deepEqual(down, { kind: "scroll", deltaX: 0, deltaY: 360 });

  const steps = buildInstantSteps(down, { width: 1200, height: 800 });
  assert.deepEqual(steps, [{ type: "scroll", x: 600, y: 400, deltaX: 0, deltaY: 360 }]);

  memory.record(0, 360, 1000);
  const more = matchInstantVoiceCommand("a little more", {
    lastScroll: memory.read(4000),
    nowMs: 4000,
  });
  assert.deepEqual(more, { kind: "repeatScroll", factor: 0.5 });
  assert.deepEqual(
    buildInstantSteps(more, { width: 1200, height: 800, lastScroll: memory.read(4000) }),
    [{ type: "scroll", x: 600, y: 400, deltaX: 0, deltaY: 180 }]
  );

  // Expired after 15 s TTL
  assert.equal(memory.read(17_000), null);
  assert.equal(matchInstantVoiceCommand("again", { lastScroll: null, nowMs: 17_000 }), null);
});

test("distinguishes literal type commands from generative writing prompts and requires cursor for click", () => {
  assert.deepEqual(matchInstantVoiceCommand('type "hello team"'), {
    kind: "type",
    text: "hello team",
  });
  assert.equal(matchInstantVoiceCommand("type an email to the design team"), null);

  const clickAction = matchInstantVoiceCommand("right click");
  assert.deepEqual(clickAction, { kind: "click", button: "right" });
  assert.throws(() => buildInstantSteps(clickAction, { cursor: null }), InstantActionError);
  assert.deepEqual(buildInstantSteps(clickAction, { cursor: [320, 480] }), [
    { type: "click", x: 320, y: 480, button: "right" },
  ]);
});

test("mapCursorToFrame projects global display and app-scoped crop coordinates into frame pixels", () => {
  const croppedViewport = {
    width: 800,
    height: 600,
    cropRegion: [100, 200, 400, 300],
  };
  assert.deepEqual(mapCursorToFrame(300, 350, croppedViewport), [400, 300]);
  assert.equal(mapCursorToFrame(50, 50, croppedViewport), null);

  const displayViewport = { width: 1280, height: 800, displayId: 2 };
  const displays = {
    2: { origin: [1440, 0], widthPt: 2560, heightPt: 1600 },
  };
  assert.deepEqual(mapCursorToFrame(2720, 800, displayViewport, displays), [640, 400]);
});

test("isVoiceStopCommand recognizes whole-utterance stops across languages without catching normal tasks", () => {
  assert.equal(isVoiceStopCommand("Stop!"), true);
  assert.equal(isVoiceStopCommand("please stop"), true);
  assert.equal(isVoiceStopCommand("Please stop, that is enough. Thank you."), true);
  assert.equal(isVoiceStopCommand("Stop, thats enough, thanks."), true);
  assert.equal(isVoiceStopCommand("Please stop sharing my screen."), false);
  assert.equal(isVoiceStopCommand("You stop."), true);
  assert.equal(isVoiceStopCommand("Could you please stop now?"), true);
  assert.equal(isVoiceStopCommand("Would you stop sharing my screen?"), false);
  assert.equal(isVoiceStopCommand("Arrête !"), true);
  assert.equal(isVoiceStopCommand("止めて"), true);
  assert.equal(isVoiceStopCommand("रुको"), true);
  assert.equal(isVoiceStopCommand("बंद करो।"), true);
  for (const stop of [
    "Stop, stop!",
    "Please stop! Please stop!",
    "Please stop, stop, stop.",
    "That’s enough! That’s enough!",
    "Arrête ! Arrête !",
    "बंद करो। बंद करो।",
  ]) {
    assert.equal(isVoiceStopCommand(stop), true, stop);
  }
  for (const cancel of ["Cancel.", "Cancela", "Annulla!", "Cancel, cancel."]) {
    assert.equal(isVoiceStopCommand(cancel), true);
    assert.equal(isVoiceStopCommand(cancel, { cancelIsAnswer: true }), false);
  }
  assert.equal(isVoiceStopCommand("stop the background build script"), false);
  assert.equal(isVoiceStopCommand("Stop, stop the timer."), false);
  assert.equal(isVoiceStopCommand("Stop the timer. Stop the timer."), false);
});
