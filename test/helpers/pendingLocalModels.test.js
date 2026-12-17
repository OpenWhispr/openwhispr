const test = require("node:test");
const assert = require("node:assert/strict");

function createStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  };
}

// Only an older build writes these, so the tests seed the stored entry directly.
function seedPending(selections) {
  localStorage.setItem("pendingLocalModelSelectionsV1", JSON.stringify(selections));
}

test("pending local model selections remain isolated by scope", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");

  seedPending({
    dictation: { provider: "whisper", modelId: "base" },
    assistant: { provider: "qwen", modelId: "qwen3.5-4b-q4_k_m" },
  });

  assert.deepEqual(pending.consumePendingLocalModel("dictation", "base"), {
    provider: "whisper",
    modelId: "base",
  });
  assert.equal(pending.hasPendingLocalModels(), true);
  assert.deepEqual(pending.readPendingLocalModels().assistant, {
    provider: "qwen",
    modelId: "qwen3.5-4b-q4_k_m",
  });
});

test("a completion cannot consume a different pending model", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");

  seedPending({ dictation: { provider: "whisper", modelId: "small" } });

  assert.equal(pending.consumePendingLocalModel("dictation", "base"), null);
  assert.equal(pending.readPendingLocalModels().dictation.modelId, "small");
  pending.forgetPendingLocalModel("dictation", "small");
  assert.equal(pending.hasPendingLocalModels(), false);
});

test("finishing onboarding drops every pending pick and the tray's flag", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");

  seedPending({
    dictation: { provider: "whisper", modelId: "base" },
    assistant: { provider: "qwen", modelId: "qwen3.5-4b-q4_k_m" },
  });
  localStorage.setItem("localSetupPending", "true");
  pending.discardPendingLocalSetup();

  assert.deepEqual(pending.readPendingLocalModels(), {});
  assert.equal(pending.hasPendingLocalModels(), false);
  assert.equal(localStorage.getItem("localSetupPending"), null);
});

test("pending local model availability distinguishes active, installed, and orphaned models", async () => {
  global.localStorage = createStorage();
  const { getPendingLocalModelAvailability } =
    await import("../../src/components/onboarding/pendingLocalModels.ts");
  const dictation = { provider: "whisper", modelId: "base" };
  const assistant = { provider: "qwen", modelId: "qwen-local" };

  assert.equal(
    getPendingLocalModelAvailability("dictation", dictation, {
      whisper: [{ model: "base", downloaded: false, isDownloading: true }],
    }),
    "downloading"
  );
  assert.equal(
    getPendingLocalModelAvailability("assistant", assistant, {
      llm: [{ id: "qwen-local", isDownloaded: true, isDownloading: false }],
    }),
    "downloaded"
  );
  assert.equal(
    getPendingLocalModelAvailability("dictation", dictation, {
      whisper: [{ model: "base", downloaded: false, isDownloading: false }],
    }),
    "missing"
  );
  assert.equal(getPendingLocalModelAvailability("dictation", dictation, {}), "unknown");
  assert.equal(
    getPendingLocalModelAvailability("dictation", dictation, {
      whisper: [{ model: dictation.modelId, success: false, downloaded: false, code: "EACCES" }],
    }),
    "unknown"
  );
});

test("local setup remembers a row still downloading and lets the tray apply it", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");
  const cleanup = { provider: "qwen", modelId: "qwen3.5-2b-q4_k_m" };

  pending.rememberPendingLocalModel("cleanup", cleanup);

  assert.deepEqual(pending.readPendingLocalModels(), { cleanup });
  assert.equal(localStorage.getItem("localSetupPending"), "true");
  assert.equal(
    pending.getPendingLocalModelAvailability("cleanup", cleanup, {
      llm: [{ id: cleanup.modelId, isDownloaded: true }],
    }),
    "downloaded"
  );
});

test("Cohere pending inventory uses the shared native manager family", async () => {
  const { getPendingLocalModelAvailability } =
    await import("../../src/components/onboarding/pendingLocalModels.ts");
  assert.equal(
    getPendingLocalModelAvailability(
      "dictation",
      {
        provider: "cohere",
        modelId: "cohere-transcribe-03-2026",
      },
      { whisper: [], parakeet: [{ model: "cohere-transcribe-03-2026", downloaded: true }] }
    ),
    "downloaded"
  );
});

test("failed background downloads count per model, and Retry starts over", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");
  seedPending({
    cleanup: { provider: "qwen", modelId: "a" },
    assistant: { provider: "qwen", modelId: "b" },
  });

  pending.recordPendingLocalModelFailure("a");
  pending.recordPendingLocalModelFailure("a");
  assert.equal(pending.readPendingLocalModels().cleanup.failedAttempts, 2);
  assert.equal(pending.readPendingLocalModels().assistant.failedAttempts, undefined);

  pending.clearPendingLocalModelFailures("a");
  assert.equal(pending.readPendingLocalModels().cleanup.failedAttempts, undefined);
  assert.equal(pending.isPendingLocalModel("a"), true);

  pending.forgetPendingLocalModelById("a");
  assert.equal(pending.isPendingLocalModel("a"), false);
});

test("a graphics pack that keeps failing is given up on", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");
  pending.rememberPendingGraphicsPack();
  assert.equal(pending.hasPendingLocalModels(), true);
  assert.equal(localStorage.getItem("localSetupPending"), "true");
  for (let attempt = 1; attempt < pending.MAX_AUTOMATIC_DOWNLOAD_ATTEMPTS; attempt++) {
    pending.recordPendingGraphicsPackFailure();
    assert.equal(pending.hasPendingGraphicsPack(), true);
  }
  pending.recordPendingGraphicsPackFailure();
  assert.equal(pending.hasPendingGraphicsPack(), false);

  pending.rememberPendingGraphicsPack();
  pending.discardPendingLocalSetup();
  assert.equal(pending.hasPendingGraphicsPack(), false);
});

test("chat only says the assistant is on its way while a text model is really downloading", async () => {
  global.localStorage = createStorage();
  const pending = await import("../../src/components/onboarding/pendingLocalModels.ts");
  const withActive = (active) => {
    global.window = { electronAPI: { modelGetActiveDownloads: async () => active } };
  };

  withActive([{ modelType: "llm", modelId: "cleanup-model" }]);
  assert.equal(await pending.isPendingAssistantModelDownloading(), false, "nothing pending");

  seedPending({ assistant: { provider: "qwen", modelId: "assistant-model" } });
  assert.equal(await pending.isPendingAssistantModelDownloading(), true, "queued behind cleanup");
  withActive([{ modelType: "parakeet", modelId: "speech" }]);
  assert.equal(await pending.isPendingAssistantModelDownloading(), false, "its download failed");
  delete global.window;
});
