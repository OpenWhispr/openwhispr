const test = require("node:test");
const assert = require("node:assert/strict");

const { listLocalTranscriptionModels } = require("../../src/helpers/localTranscriptionModels.js");
const registry = require("../../src/models/modelRegistryData.json");

const managers = (downloaded) => ({
  whisperManager: { isModelDownloaded: (m) => downloaded.has(m) },
  parakeetManager: { isModelDownloaded: (m) => downloaded.has(m) },
});

test("lists every registry model with provider, download state, and the app's default", () => {
  const models = listLocalTranscriptionModels({
    ...managers(new Set(["base", "cohere-transcribe-03-2026"])),
    env: { LOCAL_TRANSCRIPTION_PROVIDER: "whisper", LOCAL_WHISPER_MODEL: "base" },
  });

  const whisperCount = Object.keys(registry.whisperModels).length;
  const sherpaCount = Object.keys(registry.parakeetModels).length;
  assert.equal(models.length, whisperCount + sherpaCount);

  const base = models.find((m) => m.model === "base");
  assert.deepEqual(base, { provider: "whisper", model: "base", downloaded: true, default: true });

  const cohere = models.find((m) => m.model === "cohere-transcribe-03-2026");
  assert.equal(cohere.provider, "cohere");
  assert.equal(cohere.downloaded, true);
  assert.equal(cohere.default, false);

  assert.equal(models.filter((m) => m.default).length, 1);
  assert.ok(models.some((m) => m.provider === "nvidia"));
});

test("a sherpa default is read from PARAKEET_MODEL, and cloud mode yields no default", () => {
  const withParakeet = listLocalTranscriptionModels({
    ...managers(new Set()),
    env: { LOCAL_TRANSCRIPTION_PROVIDER: "nvidia", PARAKEET_MODEL: "parakeet-tdt-0.6b-v3" },
  });
  assert.deepEqual(
    withParakeet.filter((m) => m.default).map((m) => m.model),
    ["parakeet-tdt-0.6b-v3"]
  );

  const cloudMode = listLocalTranscriptionModels({ ...managers(new Set()), env: {} });
  assert.equal(
    cloudMode.some((m) => m.default),
    false
  );
});

test("a read failure stays on its CLI model while other installed models remain usable", () => {
  const { whisperManager, parakeetManager } = managers(new Set(["base", "parakeet-tdt-110m-en"]));
  const probe = whisperManager.isModelDownloaded;
  whisperManager.isModelDownloaded = (model) => {
    if (model === "small") throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    return probe(model);
  };
  const models = listLocalTranscriptionModels({ whisperManager, parakeetManager, env: {} });
  const small = models.find((row) => row.model === "small");
  assert.equal(small.code, "EACCES");
  assert.equal(small.downloaded, false);
  assert.equal(models.find((row) => row.model === "base").downloaded, true);
  assert.equal(models.find((row) => row.model === "parakeet-tdt-110m-en").downloaded, true);
});

test("a retired model is listed only while it is on disk", async () => {
  const store = await import("../../src/models/registryData.js");
  const data = structuredClone(registry);
  Object.assign(data.whisperModels.tiny, { retired: true });
  Object.assign(data.whisperModels.small, { retired: true });
  store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  try {
    const ids = listLocalTranscriptionModels({ ...managers(new Set(["tiny"])), env: {} }).map(
      (m) => m.model
    );
    assert.ok(ids.includes("tiny"), "still runs from disk");
    assert.equal(ids.includes("small"), false, "nothing to run, so not offered");
  } finally {
    store.replaceRegistryData({
      data: structuredClone(registry),
      manifestVersion: store.getRegistryVersion() + 1,
    });
  }
});
