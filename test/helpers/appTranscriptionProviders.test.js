const test = require("node:test");
const assert = require("node:assert/strict");
const { acceptCatalog } = require("../../src/models/registrySchema.cjs");
const {
  withAppTranscriptionProviders,
  isElevenLabsRealtimeSelection,
  transcriptionModelsForContext,
} = require("../../src/models/appTranscriptionProviders.js");
const { bundledRegistryData: bundled } = require("../../src/models/registryData.js");
const vendored = require("../../src/models/modelRegistryData.json");

const openRouter = (catalog) => catalog.transcriptionProviders.find((p) => p.id === "openrouter");
const elevenLabs = (catalog) => catalog.transcriptionProviders.find((p) => p.id === "elevenlabs");
const cohere = (catalog) => catalog.transcriptionProviders.find((p) => p.id === "cohere");

// main.js hands the loader this bundle, and the loader keeps only providers the bundle has.
// Publications made before model-registry/ listed OpenRouter don't have it.
test("OpenRouter survives a live catalog that does not list it", () => {
  const unlisted = {
    ...vendored,
    transcriptionProviders: vendored.transcriptionProviders.filter((p) => p.id !== "openrouter"),
  };
  const applied = acceptCatalog(unlisted, bundled, "1.12.1");

  assert.deepEqual(
    openRouter(applied).models.map((model) => model.id),
    openRouter(vendored).models.map((model) => model.id)
  );
  assert.equal(openRouter(applied).baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(openRouter(applied).defaultModel, openRouter(vendored).defaultModel);
});

test("a catalog that lists a provider keeps its own entry", () => {
  const listed = {
    ...vendored,
    transcriptionProviders: [
      ...vendored.transcriptionProviders,
      { id: "elevenlabs", name: "ElevenLabs", baseUrl: "https://api.elevenlabs.io/v1", models: [] },
    ],
  };
  const merged = withAppTranscriptionProviders(listed);
  assert.equal(merged.transcriptionProviders.filter((p) => p.id === "elevenlabs").length, 1);
  assert.deepEqual(elevenLabs(merged).models, []);
});

test("ElevenLabs survives a live catalog that does not list it", () => {
  assert.equal(elevenLabs(vendored), undefined, "sync the catalog, then drop the app's entry");
  const applied = acceptCatalog(vendored, bundled, "1.11.1");

  assert.deepEqual(
    elevenLabs(applied).models.map((model) => model.id),
    ["scribe_v3", "scribe_v3_live", "scribe_v2"]
  );
  assert.equal(elevenLabs(applied).defaultModel, "scribe_v3");
  assert.equal(elevenLabs(applied).batchModel, "scribe_v3");
  const realtime = elevenLabs(applied).models.find((model) => model.id === "scribe_v3_live");
  assert.equal(realtime.streaming, true);
});

test("ElevenLabs realtime rule offers Scribe Live in dictation and meeting, and hides it in upload", () => {
  const published = {
    ...vendored,
    transcriptionProviders: [
      ...vendored.transcriptionProviders,
      {
        id: "elevenlabs",
        name: "ElevenLabs",
        baseUrl: "https://api.elevenlabs.io/v1",
        defaultModel: "scribe_v3",
        batchModel: "scribe_v3",
        models: [
          { id: "scribe_v3", name: "Scribe v3", description: "Batch" },
          { id: "scribe_v3_live", name: "Scribe v3 Live", description: "Live", streaming: true },
        ],
      },
    ],
  };
  const applied = acceptCatalog(published, bundled, "1.11.1");
  const models = applied.transcriptionProviders.find(
    (provider) => provider.id === "elevenlabs"
  ).models;
  const live = models.find((model) => model.id === "scribe_v3_live");

  assert.deepEqual(Object.keys(live).sort(), ["description", "id", "name", "streaming"]);
  assert.equal(isElevenLabsRealtimeSelection("elevenlabs", live.id), true);
  assert.equal(isElevenLabsRealtimeSelection("elevenlabs", "scribe_v4_live"), true);
  assert.equal(isElevenLabsRealtimeSelection("elevenlabs", "scribe_v3"), false);
  assert.equal(isElevenLabsRealtimeSelection("gemini", "scribe_v3_live"), false);
  assert.deepEqual(
    transcriptionModelsForContext("elevenlabs", models, "dictation").map((m) => m.id),
    ["scribe_v3", "scribe_v3_live", "scribe_v2"]
  );
  assert.deepEqual(
    transcriptionModelsForContext("elevenlabs", models, "meeting").map((m) => m.id),
    ["scribe_v3_live"]
  );
  assert.deepEqual(
    transcriptionModelsForContext("elevenlabs", models, "upload").map((m) => m.id),
    ["scribe_v3", "scribe_v2"]
  );
});

test("Cohere survives a live catalog that does not list it and stays batch-only", () => {
  assert.equal(cohere(vendored), undefined, "sync the catalog, then drop the app's entry");
  const applied = acceptCatalog(vendored, bundled, "1.12.3");

  assert.deepEqual(
    cohere(applied).models.map((model) => model.id),
    ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"]
  );
  assert.equal(cohere(applied).defaultModel, "cohere-transcribe-2.0");
  for (const model of cohere(applied).models) {
    assert.equal(model.streaming, undefined, `${model.id} must stay batch-only`);
  }
});

test("Zoom Scribe survives a live catalog that does not list it and exposes its default streaming model", () => {
  const zoom = (catalog) => catalog.transcriptionProviders.find((p) => p.id === "zoom");
  assert.equal(zoom(vendored), undefined, "sync the catalog, then drop the app's entry");
  const applied = acceptCatalog(vendored, bundled, "1.12.3");

  assert.equal(zoom(applied).defaultModel, "zoom-scribe-multilingual");
  assert.ok(zoom(applied).models.some((model) => model.id === "zoom-scribe-en"));
  assert.ok(zoom(applied).models.some((model) => model.id === "zoom-scribe-en-pro"));
  for (const model of zoom(applied).models) {
    assert.equal(model.streaming, true, `${model.id} must advertise streaming`);
  }
});
