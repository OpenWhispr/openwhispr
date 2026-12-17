const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/describeTransformError.ts");
const t = (key, params) => (params ? `${key}|${JSON.stringify(params)}` : key);
const failedTitle = 'transforms.errors.failedTitle|{"name":"Polish"}';

test("a model that can't run transforms points at its settings", async () => {
  const { describeTransformError } = await load();
  for (const [error, description] of [
    [
      { code: "TRANSFORM_NO_MODEL", messageKey: "transforms.errors.cleanupOnlyModel" },
      "transforms.errors.cleanupOnlyModel",
    ],
    [{ code: "MODEL_NOT_DOWNLOADED", message: "Model x" }, "transforms.errors.noModel"],
  ]) {
    assert.deepEqual(describeTransformError(error, "Polish", t), {
      title: 'transforms.errors.didntRunTitle|{"name":"Polish"}',
      description,
      settingsTarget: "dictationCleanup",
    });
  }
});

test("an unusable reply uses the selection edit's copy", async () => {
  const { describeTransformError } = await load();
  assert.deepEqual(describeTransformError({ code: "SELECTION_EDIT_EMPTY_RESPONSE" }, "Polish", t), {
    title: failedTitle,
    description: "hooks.audioRecording.selectionEditing.emptyResponse",
  });
});

test("a provider failure keeps its own copy and settings target", async () => {
  const { describeTransformError } = await load();
  const out = describeTransformError(
    {
      message: "OpenAI rejected your API key.",
      messageKey: "providerErrors.authFailed",
      messageParams: { provider: "OpenAI" },
      settingsTarget: "llms",
    },
    "Polish",
    t
  );
  assert.equal(out.title, failedTitle);
  assert.equal(out.description, 'providerErrors.authFailed|{"provider":"OpenAI"}');
  assert.equal(out.settingsTarget, "llms");
});

test("a raw English message reaches Copy details only", async () => {
  const { describeTransformError } = await load();
  assert.deepEqual(describeTransformError(new Error("socket hang up"), "Polish", t), {
    title: failedTitle,
    description: "transforms.errors.failedGeneric",
    technicalDetails: { underlyingError: "socket hang up" },
  });
});
