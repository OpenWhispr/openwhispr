const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const transformSlots = require("../../src/helpers/transformSlots");

async function loadTransforms() {
  const modPath = pathToFileURL(path.resolve(__dirname, "../../src/helpers/transforms.js")).href;
  return import(modPath);
}

test("transformSlots validates and parses transform slot names safely", () => {
  assert.equal(transformSlots.isValidTransformId("polish"), true);
  assert.equal(transformSlots.isValidTransformId("prompt-engineer"), true);
  assert.equal(transformSlots.isValidTransformId("custom_abc123"), true);
  assert.equal(transformSlots.isValidTransformId(""), false);
  assert.equal(transformSlots.isValidTransformId("../evil"), false);
  assert.equal(transformSlots.isValidTransformId("has space"), false);
  assert.equal(transformSlots.isValidTransformId("semi;colon"), false);

  assert.equal(transformSlots.toTransformSlot("polish"), "transform:polish");
  assert.throws(() => transformSlots.toTransformSlot("../bad"));
  assert.equal(transformSlots.parseTransformSlot("transform:polish"), "polish");
  assert.equal(transformSlots.parseTransformSlot("transform:../bad"), null);
  assert.equal(transformSlots.parseTransformSlot("translation"), null);
  assert.equal(transformSlots.isTransformSlot("transform:custom_1"), true);
  assert.equal(transformSlots.isTransformSlot("dictation"), false);
});

test("createDefaultTransforms seeds Polish and Prompt Engineer as editable starters", async () => {
  const { createDefaultTransforms, POLISH_TRANSFORM_ID, PROMPT_ENGINEER_TRANSFORM_ID } =
    await loadTransforms();
  const defaults = createDefaultTransforms();

  assert.equal(defaults.length, 2);
  assert.equal(defaults[0].id, POLISH_TRANSFORM_ID);
  assert.equal(defaults[0].presetId, POLISH_TRANSFORM_ID);
  assert.equal(defaults[0].respectToneStyle, true);
  assert.equal(defaults[1].id, PROMPT_ENGINEER_TRANSFORM_ID);
  assert.equal(defaults[1].presetId, PROMPT_ENGINEER_TRANSFORM_ID);
  assert.equal(defaults[1].respectToneStyle, false);
});

test("Polish and Make concise keep each you form", async () => {
  const { TRANSFORM_PRESETS } = await loadTransforms();
  for (const id of ["polish", "concise"]) {
    const preset = TRANSFORM_PRESETS.find((entry) => entry.id === id);
    assert.match(preset.instructions, /each 'you' form \(such as du\/Sie/, id);
  }
});

test("normalizeCustomTransforms filters invalid and duplicate IDs while preserving valid presets", async () => {
  const { normalizeCustomTransforms, POLISH_TRANSFORM_ID } = await loadTransforms();
  const normalized = normalizeCustomTransforms([
    {
      id: POLISH_TRANSFORM_ID,
      name: "  Custom Polish  ",
      instructions: "  Keep it crisp  ",
      respectToneStyle: true,
    },
    { id: "bad id!", name: "Bad", instructions: "Nope" },
    {
      id: "custom_1",
      name: "  Exec Summary  ",
      instructions: "  Summarize briefly  ",
      respectToneStyle: true,
      presetId: "unknown-preset",
    },
    { id: "custom_1", name: "Duplicate", instructions: "Ignored" },
    { id: "custom_2", name: "Missing instructions", instructions: "   " },
    {
      id: "custom_3",
      name: "Bullets",
      instructions: "Turn into bullets",
      presetId: POLISH_TRANSFORM_ID,
    },
  ]);

  assert.deepEqual(normalized, [
    {
      id: POLISH_TRANSFORM_ID,
      name: "Custom Polish",
      instructions: "Keep it crisp",
      respectToneStyle: true,
    },
    {
      id: "custom_1",
      name: "Exec Summary",
      instructions: "Summarize briefly",
      respectToneStyle: true,
    },
    {
      id: "custom_3",
      name: "Bullets",
      instructions: "Turn into bullets",
      respectToneStyle: false,
      presetId: POLISH_TRANSFORM_ID,
    },
  ]);
});

test("normalizeTransformHotkeys keeps only valid non-empty transform bindings", async () => {
  const { normalizeTransformHotkeys } = await loadTransforms();
  assert.deepEqual(
    normalizeTransformHotkeys({
      polish: "  Option+1  ",
      "prompt-engineer": "",
      "../invalid": "Option+2",
      custom_1: "Control+Alt+P",
    }),
    {
      polish: "Option+1",
      custom_1: "Control+Alt+P",
    }
  );
});

test("findTransformById resolves transforms from the user list and respects deletions", async () => {
  const {
    createDefaultTransforms,
    findTransformById,
    POLISH_TRANSFORM_ID,
    PROMPT_ENGINEER_TRANSFORM_ID,
  } = await loadTransforms();
  const list = [
    ...createDefaultTransforms(),
    { id: "custom_a", name: "Shorten", instructions: "Make shorter", respectToneStyle: true },
  ];

  const polish = findTransformById(POLISH_TRANSFORM_ID, list);
  assert.equal(polish?.respectToneStyle, true);
  assert.equal(polish?.presetId, POLISH_TRANSFORM_ID);

  const pe = findTransformById(PROMPT_ENGINEER_TRANSFORM_ID, list);
  assert.equal(pe?.respectToneStyle, false);

  const foundCustom = findTransformById("custom_a", list);
  assert.equal(foundCustom?.name, "Shorten");
  assert.equal(foundCustom?.instruction, "Make shorter");
  assert.equal(foundCustom?.respectToneStyle, true);

  assert.equal(findTransformById(POLISH_TRANSFORM_ID, []), null);
  assert.equal(findTransformById("unknown", list), null);
});

test("hosted and local prompts include dictionary hints, tone, and completion rules", async () => {
  const {
    buildHostedTransformSystemPrompt,
    buildLocalTransformSystemPrompt,
    buildTransformUserPrompt,
    extractTransformReplacement,
  } = await loadTransforms();

  const marker = "__OPENWHISPR_SELECTION_COMPLETE_test";
  const hostedPrompt = buildHostedTransformSystemPrompt({
    dictionary: ["OpenWhispr", "Parakeet"],
    toneSentence: "Write casually.",
    completionMarker: marker,
  });
  assert.match(hostedPrompt, /OpenWhispr/);
  assert.match(hostedPrompt, /Write casually\./);
  assert.match(hostedPrompt, new RegExp(marker));
  assert.doesNotMatch(hostedPrompt, /__OPENWHISPR_SELECTION_QUESTION__/);

  const hostedUser = buildTransformUserPrompt("Polish this", "hello world", { local: false });
  assert.deepEqual(JSON.parse(hostedUser), {
    spokenInstruction: "Polish this",
    selectedText: "hello world",
  });

  const localPrompt = buildLocalTransformSystemPrompt({
    instruction: "Tighten the text.",
    dictionary: ["Zustand"],
    toneSentence: "Write formally.",
  });
  assert.match(localPrompt, /Tighten the text\./);
  assert.match(localPrompt, /Zustand/);
  assert.match(localPrompt, /Write formally\./);
  assert.match(localPrompt, /"replacement"/);

  const localUser = buildTransformUserPrompt("Tighten", "hello", { local: true });
  assert.match(localUser, /"hello"/);

  assert.equal(
    extractTransformReplacement(`Clean result.${marker}`, {
      local: false,
      completionMarker: marker,
    }),
    "Clean result."
  );
  assert.equal(
    extractTransformReplacement('{"replacement":"Clean local."}', { local: true }),
    "Clean local."
  );
  assert.throws(
    () =>
      extractTransformReplacement(`__OPENWHISPR_SELECTION_QUESTION__${marker}`, {
        local: false,
        completionMarker: marker,
      }),
    /invalid transform response/i
  );
  assert.throws(
    () =>
      extractTransformReplacement('{"replacement":"__OPENWHISPR_SELECTION_QUESTION__"}', {
        local: true,
      }),
    /invalid transform response/i
  );
});

test("getTransformDisplayName and getTransformDisplayDescription resolve localized presets and custom edits", async () => {
  const {
    createDefaultTransforms,
    getTransformDisplayDescription,
    getTransformDisplayName,
    POLISH_TRANSFORM_ID,
    PROMPT_ENGINEER_TRANSFORM_ID,
  } = await loadTransforms();
  const labels = {
    "transforms.presets.polish.name": "Peaufiner",
    "transforms.presets.polish.description": "Améliorer la clarté.",
    "transforms.presets.promptEngineer.name": "Prompt Engineer",
    "transforms.title": "Rewrites",
  };
  const t = (key, opts) => labels[key] || opts?.defaultValue || key;
  const list = [
    ...createDefaultTransforms(),
    { id: "custom_1", name: "Exec Summary", instructions: "Summarize concisely" },
  ];

  assert.equal(getTransformDisplayName(POLISH_TRANSFORM_ID, list, t), "Peaufiner");
  assert.equal(getTransformDisplayDescription(list[0], t), "Améliorer la clarté.");
  assert.equal(getTransformDisplayName(PROMPT_ENGINEER_TRANSFORM_ID, list, t), "Prompt Engineer");
  assert.equal(getTransformDisplayName("custom_1", list, t), "Exec Summary");
  assert.equal(getTransformDisplayDescription(list[2], t), "Summarize concisely");
  assert.equal(getTransformDisplayName("missing_id", list, t), "Rewrites");

  // Once edited (presetId cleared), literal saved name and instructions are displayed.
  const edited = [
    { id: POLISH_TRANSFORM_ID, name: "My Polish", instructions: "Keep it super casual." },
  ];
  assert.equal(getTransformDisplayName(POLISH_TRANSFORM_ID, edited, t), "My Polish");
  assert.equal(getTransformDisplayDescription(edited[0], t), "Keep it super casual.");
});

test("mapTransformCaptureFailure maps capture statuses and error codes cleanly", async () => {
  const { mapTransformCaptureFailure } = await loadTransforms();
  assert.deepEqual(mapTransformCaptureFailure(null), { kind: "empty_selection" });
  assert.deepEqual(mapTransformCaptureFailure({ status: "none" }), { kind: "empty_selection" });
  assert.deepEqual(mapTransformCaptureFailure({ status: "too_large", maxCharacters: 6000 }), {
    kind: "too_large",
    maxCharacters: 6000,
  });
  assert.deepEqual(mapTransformCaptureFailure({ status: "target_changed" }), {
    kind: "target_changed",
  });
  assert.deepEqual(
    mapTransformCaptureFailure({ status: "unavailable", code: "accessibility_unavailable" }),
    { kind: "accessibility_unavailable" }
  );
  assert.deepEqual(mapTransformCaptureFailure({ status: "unavailable", code: "modifiers_held" }), {
    kind: "modifiers_held",
  });
  assert.deepEqual(mapTransformCaptureFailure({ status: "unavailable", code: "other" }), {
    kind: "capture_failed",
    code: "other",
  });
});

test("the compositor command shown for a transform is the one the D-Bus service answers", async () => {
  const { buildTransformBindCommand, buildTransformConflictSlots } = await loadTransforms();
  const { buildToggleCommand } = require("../../src/helpers/linuxDbusService");
  assert.equal(
    buildTransformBindCommand("custom_1"),
    buildToggleCommand(transformSlots.toTransformSlot("custom_1"))
  );
  assert.throws(() => buildTransformBindCommand("bad;id"));

  const t = (_k, o) => o?.defaultValue ?? _k;
  const slots = buildTransformConflictSlots(
    { polish: "F6", custom_1: "F7" },
    [
      { id: "polish", name: "Polish", instructions: "x", presetId: "polish" },
      { id: "custom_1", name: "Formal", instructions: "y" },
    ],
    t,
    "polish"
  );
  assert.deepEqual(slots, [{ label: "Formal", hotkey: "F7" }]);
});
