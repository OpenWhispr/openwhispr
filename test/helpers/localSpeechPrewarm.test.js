const assert = require("node:assert/strict");
const test = require("node:test");
const { createLocalSpeechPrewarm } = require("../../src/helpers/localSpeechPrewarm");
const CohereOnnxServer = require("../../src/helpers/cohereOnnxServer");

test("localSpeechPrewarm starts a cold downloaded server when recording begins without disrupting active servers", () => {
  const starts = [];
  let parakeetStatus = { running: false, starting: false };
  let whisperStatus = { running: false, starting: false };
  const downloaded = new Set(["cohere-transcribe-2.0", "small"]);

  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: {
      isModelDownloaded: (id) => downloaded.has(id),
      getServerStatus: () => parakeetStatus,
      startServer: async (model, language) => starts.push({ engine: "parakeet", model, language }),
    },
    whisperManager: {
      isModelDownloaded: (id) => downloaded.has(id),
      getServerStatus: () => whisperStatus,
      startServer: async (model) => starts.push({ engine: "whisper", model }),
    },
  });

  prewarm.setRoute({ engine: "parakeet", model: "cohere-transcribe-2.0", language: "auto" });
  prewarm.setLifecycleState("preparing");
  assert.deepEqual(starts, []);

  prewarm.setLifecycleState("recording");
  assert.deepEqual(starts, [
    { engine: "parakeet", model: "cohere-transcribe-2.0", language: "auto" },
  ]);

  // Repeated recording state or busy server (e.g. active meeting) never restarts.
  parakeetStatus = { running: true, starting: false };
  prewarm.setLifecycleState("idle");
  prewarm.setLifecycleState("recording");
  assert.equal(starts.length, 1);

  // Switching to a cold downloaded Whisper model while recording warms Whisper.
  prewarm.setRoute({ engine: "whisper", model: "small" });
  assert.deepEqual(starts[1], { engine: "whisper", model: "small" });

  // Undownloaded models are skipped cleanly.
  prewarm.setLifecycleState("idle");
  prewarm.setRoute({ engine: "parakeet", model: "missing-model" });
  prewarm.setLifecycleState("recording");
  assert.equal(starts.length, 2);
});

test("CohereOnnxServer.setKeepResident suppresses and restores the idle unload timer", () => {
  const server = new CohereOnnxServer({ availabilityCheck: () => true });
  server.ready = true;

  server.setKeepResident(true);
  server._resetIdleTimer();
  assert.equal(server.idleTimer, null);

  server.setKeepResident(false);
  assert.notEqual(server.idleTimer, null);
  server._clearIdleTimer();
});
