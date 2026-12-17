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

test("normalizeCustomTransforms filters invalid, duplicate, and built-in IDs", async () => {
  const { normalizeCustomTransforms, POLISH_TRANSFORM_ID } = await loadTransforms();
  const normalized = normalizeCustomTransforms([
    { id: POLISH_TRANSFORM_ID, name: "Override", instructions: "Nope" },
    { id: "bad id!", name: "Bad", instructions: "Nope" },
    {
      id: "custom_1",
      name: "  Exec Summary  ",
      instructions: "  Summarize briefly  ",
      respectToneStyle: true,
    },
    { id: "custom_1", name: "Duplicate", instructions: "Ignored" },
    { id: "custom_2", name: "Missing instructions", instructions: "   " },
    { id: "custom_3", name: "Bullets", instructions: "Turn into bullets" },
  ]);

  assert.deepEqual(normalized, [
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

test("findTransformById resolves built-in and custom transforms", async () => {
  const { findTransformById, POLISH_TRANSFORM_ID, PROMPT_ENGINEER_TRANSFORM_ID } =
    await loadTransforms();
  const custom = [
    { id: "custom_a", name: "Shorten", instructions: "Make shorter", respectToneStyle: true },
  ];

  const polish = findTransformById(POLISH_TRANSFORM_ID, custom);
  assert.equal(polish?.builtIn, true);
  assert.equal(polish?.respectToneStyle, true);

  const pe = findTransformById(PROMPT_ENGINEER_TRANSFORM_ID, custom);
  assert.equal(pe?.builtIn, true);
  assert.equal(pe?.respectToneStyle, false);

  const foundCustom = findTransformById("custom_a", custom);
  assert.equal(foundCustom?.builtIn, false);
  assert.equal(foundCustom?.name, "Shorten");
  assert.equal(foundCustom?.instruction, "Make shorter");
  assert.equal(foundCustom?.respectToneStyle, true);

  assert.equal(findTransformById("unknown", custom), null);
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

test("getTransformDisplayName resolves built-in, custom, and fallback labels", async () => {
  const { getTransformDisplayName, POLISH_TRANSFORM_ID, PROMPT_ENGINEER_TRANSFORM_ID } =
    await loadTransforms();
  const labels = {
    "transforms.builtIn.polish.name": "Polish",
    "transforms.builtIn.promptEngineer.name": "Prompt Engineer",
    "transforms.title": "Transforms",
  };
  const t = (key) => labels[key] || key;
  const custom = [{ id: "custom_1", name: "Exec Summary", instructions: "Summarize" }];

  assert.equal(getTransformDisplayName(POLISH_TRANSFORM_ID, custom, t), "Polish");
  assert.equal(getTransformDisplayName(PROMPT_ENGINEER_TRANSFORM_ID, custom, t), "Prompt Engineer");
  assert.equal(getTransformDisplayName("custom_1", custom, t), "Exec Summary");
  assert.equal(getTransformDisplayName("missing_id", custom, t), "Transforms");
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
