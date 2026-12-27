const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  listLocalCleanupModels,
  buildMainCleanupSystemPrompt,
  cleanupLocalTranscript,
} = require("../../src/helpers/localTranscriptCleanup");

const FIXTURE_PATH = path.join(__dirname, "../fixtures/tunedCleanupPrompts.json");

test("buildMainCleanupSystemPrompt matches pinned tuned cleanup prompt fixtures", async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
  const byName = new Map(fixture.cases.map((c) => [c.name, c]));

  assert.equal(
    await buildMainCleanupSystemPrompt("openwhispr-text-edit-2b-v1-q4_k_m", { env: {} }),
    byName.get("no dictionary, no tone").system
  );
  assert.equal(
    await buildMainCleanupSystemPrompt("openwhispr-text-edit-2b-v1-q4_k_m", {
      dictionaryWords: ["Piha", "OpenWhispr"],
      env: {},
    }),
    byName.get("personal words and a snippet trigger").system
  );
  assert.equal(
    await buildMainCleanupSystemPrompt("openwhispr-text-edit-2b-v1-q4_k_m", {
      language: "es",
      env: {},
    }),
    byName.get("language set to Spanish").system
  );

  const gbPrompt = await buildMainCleanupSystemPrompt("openwhispr-text-edit-2b-v1-q4_k_m", {
    language: "en-GB",
    env: {},
  });
  assert.match(gbPrompt, /British English/);
  assert.match(gbPrompt, /15 January 2026/);
});

test("listLocalCleanupModels reports downloaded state and configured default", async () => {
  const downloadedSet = new Set(["openwhispr-text-edit-2b-v1-q4_k_m"]);
  const models = await listLocalCleanupModels({
    modelManager: {
      isModelDownloaded: async (id) => downloadedSet.has(id),
    },
    env: {
      CLEANUP_PROVIDER: "local",
      LOCAL_CLEANUP_MODEL: "openwhispr-text-edit-2b-v1-q4_k_m",
    },
  });

  const textEdit2b = models.find((m) => m.model === "openwhispr-text-edit-2b-v1-q4_k_m");
  assert.ok(textEdit2b);
  assert.equal(textEdit2b.default, true);
  assert.equal(textEdit2b.downloaded, true);

  const other = models.find((m) => m.model !== "openwhispr-text-edit-2b-v1-q4_k_m");
  assert.ok(other);
  assert.equal(other.default, false);
  assert.equal(other.downloaded, false);
});

test("cleanupLocalTranscript chunks profiled models, honors synced prompts, and guards invalid outputs", async () => {
  const seen = [];
  const reasoningService = {
    isProcessing: false,
    _processingDone: null,
    cancel() {},
    async processText(userContent, model, config) {
      seen.push({ userContent, model, config });
      return userContent.replace(/^<transcript>\n|\n<\/transcript>$/g, "").replace(/\bum\s+/gi, "");
    },
  };

  const longSentence = "Um this is a test sentence with ten spoken words here.";
  const longText = Array.from({ length: 70 }, () => longSentence).join(" ");
  const cleanedLong = await cleanupLocalTranscript(longText, {
    model: "openwhispr-text-edit-2b-v1-q4_k_m",
    reasoningService,
    env: {},
  });
  assert.equal(seen.length, 2, "700-word input splits across 600-word sentence boundaries");
  assert.equal(seen[0].config.temperature, 0);
  assert.equal(seen[0].config.disableThinking, true);
  assert.doesNotMatch(cleanedLong.text, /\bUm\b/);

  seen.length = 0;
  const customSynced = "Custom cleanup instruction";
  await cleanupLocalTranscript("um hello world", {
    model: "openwhispr-text-edit-2b-v1-q4_k_m",
    syncedModelId: "openwhispr-text-edit-2b-v1-q4_k_m",
    syncedPrompt: customSynced,
    reasoningService: {
      isProcessing: false,
      _processingDone: null,
      cancel() {},
      async processText(userContent, model, config) {
        seen.push({ userContent, model, config });
        return "Hello world.";
      },
    },
    env: {},
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].config.systemPrompt, customSynced);
  assert.match(seen[0].userContent, /Output only the cleaned transcript\.$/);

  const fallback = await cleanupLocalTranscript(
    "Please send the quarterly product roadmap before Friday afternoon.",
    {
      model: "openwhispr-text-edit-2b-v1-q4_k_m",
      reasoningService: {
        isProcessing: false,
        _processingDone: null,
        cancel() {},
        async processText() {
          return "";
        },
      },
      env: {},
    }
  );
  assert.equal(fallback.text, "Please send the quarterly product roadmap before Friday afternoon.");
  assert.match(fallback.warning, /original text was kept/i);
});
