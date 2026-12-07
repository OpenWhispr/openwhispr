const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ANNOTATE_DELIVERY_MODES,
  DEFAULT_ANNOTATE_DELIVERY_MODE,
  normalizeAnnotateDeliveryMode,
  buildPathText,
  planAnnotateDelivery,
} = require("../../src/helpers/annotateDeliveryPlan.js");

test("modes are auto, save-file and clipboard, defaulting to auto", () => {
  assert.deepEqual(ANNOTATE_DELIVERY_MODES, ["auto", "save-file", "clipboard"]);
  assert.equal(DEFAULT_ANNOTATE_DELIVERY_MODE, "auto");
  assert.equal(normalizeAnnotateDeliveryMode("clipboard"), "clipboard");
  assert.equal(normalizeAnnotateDeliveryMode("nope"), "auto");
  assert.equal(normalizeAnnotateDeliveryMode(undefined), "auto");
});

test("auto in a GUI app pastes the image, then the transcript", () => {
  for (const platform of ["darwin", "win32"]) {
    const plan = planAnnotateDelivery({
      mode: "auto",
      isTerminal: false,
      transcript: "  circle this button  ",
      platform,
    });
    assert.deepEqual(plan, {
      mode: "auto",
      saveFile: false,
      pasteImage: true,
      pasteText: "transcript",
      copyImageAndText: false,
      transcript: "circle this button",
      fellBackToFile: false,
      outcome: "pasted",
    });
  }
});

test("auto falls back to a saved file and its path for terminals and on Linux", () => {
  const cases = [
    { isTerminal: true, platform: "darwin" },
    { isTerminal: true, platform: "win32" },
    { isTerminal: false, platform: "linux" },
    { isTerminal: true, platform: "linux" },
  ];
  for (const target of cases) {
    const plan = planAnnotateDelivery({ mode: "auto", transcript: "fix this", ...target });
    assert.equal(plan.saveFile, true, JSON.stringify(target));
    assert.equal(plan.pasteImage, false);
    assert.equal(plan.pasteText, "path");
    assert.equal(plan.copyImageAndText, false);
    assert.equal(plan.fellBackToFile, true);
    assert.equal(plan.outcome, "saved");
  }
});

test("save-file always saves and pastes the path, without a fallback flag", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    for (const isTerminal of [true, false]) {
      const plan = planAnnotateDelivery({
        mode: "save-file",
        isTerminal,
        transcript: "",
        platform,
      });
      assert.equal(plan.saveFile, true);
      assert.equal(plan.pasteImage, false);
      assert.equal(plan.pasteText, "path");
      assert.equal(plan.fellBackToFile, false);
      assert.equal(plan.outcome, "saved");
    }
  }
});

test("clipboard copies image and text and pastes nothing", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const plan = planAnnotateDelivery({
      mode: "clipboard",
      isTerminal: true,
      transcript: "hi",
      platform,
    });
    assert.equal(plan.copyImageAndText, true);
    assert.equal(plan.saveFile, false);
    assert.equal(plan.pasteImage, false);
    assert.equal(plan.pasteText, "none");
    assert.equal(plan.fellBackToFile, false);
    assert.equal(plan.outcome, "copied");
    assert.equal(plan.transcript, "hi");
  }
});

test("an empty transcript is omitted", () => {
  for (const transcript of ["", "   \n", undefined, null, 42]) {
    const plan = planAnnotateDelivery({
      mode: "auto",
      isTerminal: false,
      transcript,
      platform: "win32",
    });
    assert.equal(plan.transcript, "");
    assert.equal(plan.pasteText, "none");
    assert.equal(plan.pasteImage, true);
  }
  assert.equal(buildPathText("/tmp/a.png", "  ", "darwin"), "'/tmp/a.png'");
  assert.equal(buildPathText("C:\\a.png", "  ", "win32"), '"C:\\a.png"');
});

test("an unknown mode plans like auto", () => {
  assert.deepEqual(
    planAnnotateDelivery({ mode: "bogus", isTerminal: false, transcript: "x", platform: "darwin" }),
    planAnnotateDelivery({ mode: "auto", isTerminal: false, transcript: "x", platform: "darwin" })
  );
  assert.equal(planAnnotateDelivery().mode, "auto");
});

test("the path text quotes paths with spaces and follows with the transcript on the same line", () => {
  assert.equal(
    buildPathText(
      "C:\\Users\\Jane Doe\\annotations\\openwhispr-annotation-1.png",
      " look here ",
      "win32"
    ),
    '"C:\\Users\\Jane Doe\\annotations\\openwhispr-annotation-1.png" look here'
  );
  for (const platform of ["darwin", "linux"]) {
    assert.equal(
      buildPathText("/Users/jane/My Shots/a.png", "two\nlines", platform),
      "'/Users/jane/My Shots/a.png' two\nlines"
    );
  }
});

test("a POSIX path text is inert in a shell: nothing in the path expands", () => {
  for (const platform of ["darwin", "linux"]) {
    const text = buildPathText("/Users/x/$(id) `whoami` it's\\here/a.png", "", platform);
    assert.equal(text, "'/Users/x/$(id) `whoami` it'\\''s\\here/a.png'");
    // The path never ends the line, so a terminal submits nothing by itself.
    assert.equal(buildPathText("/tmp/a.png", "look", platform).includes("\n"), false);
  }
});
