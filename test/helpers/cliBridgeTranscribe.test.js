const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { createAudioFeaturePolicy } = require("../../src/helpers/audioFeaturePolicy");
const { createLocalModelPolicyGate } = require("../../src/helpers/localModelPolicyGate");
const { managedPolicy } = require("./harness/policyFixtures");
const { deferred } = require("./harness/deferred");

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() } };
  }
  if (request === "./windowBroadcast") return { broadcastToWindows() {} };
  return originalLoad.call(this, request, parent, isMain);
};

const CliBridge = require("../../src/helpers/cliBridge.js");
const { call } = require("./harness/cliBridge.js");

const MODELS = [
  { provider: "whisper", model: "base", downloaded: true, default: true },
  { provider: "whisper", model: "large", downloaded: false, default: false },
  { provider: "nvidia", model: "parakeet-tdt-0.6b-v3", downloaded: true, default: false },
];

const CLEANUP_MODELS = [
  {
    provider: "openwhispr-local",
    model: "openwhispr-text-edit-2b-v1-q4_k_m",
    downloaded: true,
    default: true,
  },
  {
    provider: "openwhispr-local",
    model: "openwhispr-text-edit-4b-v1-q4_k_m",
    downloaded: false,
    default: false,
  },
  { provider: "qwen", model: "qwen3.5-4b-q4_k_m", downloaded: true, default: false },
];

function createBridge(
  models = MODELS,
  snapshot = { success: true, managed: false },
  cleanupModels = CLEANUP_MODELS
) {
  const calls = { approved: [], transcribed: [], cleaned: [] };
  const policy = createAudioFeaturePolicy({ getPolicy: async () => snapshot });
  const bridge = new CliBridge({
    databaseManager: {},
    _audioFeaturePolicy: policy,
    _localModelPolicy: createLocalModelPolicyGate({
      getPolicy: async () =>
        snapshot.policy
          ? {
              ...snapshot,
              policy: {
                ...managedPolicy({ transcription: { allowedModes: ["local"] } }),
                ...snapshot.policy,
                features: {
                  agentEnabled: false,
                  webSearchEnabled: false,
                  ...snapshot.policy.features,
                },
              },
            }
          : snapshot,
      getIdentity: () => 1,
      getAppVersion: () => "1.11.1",
    }),
    listLocalTranscriptionModels: () => models,
    listLocalCleanupModels: async () => cleanupModels,
    approveAudioPath: (p) => calls.approved.push(p),
    transcribeLocalFile: async (p, options) => {
      calls.transcribed.push({ path: p, options });
      return { success: true, text: "hello from disk" };
    },
    cleanupLocalTranscript: async (text, options) => {
      calls.cleaned.push({ text, options });
      return { text: "Hello from disk." };
    },
  });
  return { bridge, calls, policy };
}

function audioFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-cli-transcribe-"));
  const file = path.join(dir, "memo.wav");
  fs.writeFileSync(file, "RIFF....WAVE");
  return { dir, file };
}

test("GET /v1/transcribe/models lists every local model with its state", async () => {
  const { bridge } = createBridge();
  assert.deepEqual(await call(bridge, "GET", "/v1/transcribe/models"), { data: MODELS });
});

test("CLI filters approvals and refuses a blocked default without switching models", async () => {
  const { bridge, calls } = createBridge(MODELS, {
    success: true,
    managed: true,
    policy: managedPolicy({
      transcription: { allowedModes: ["local"], allowedLocalModels: ["parakeet-tdt-0.6b-v3"] },
    }),
  });
  assert.deepEqual((await call(bridge, "GET", "/v1/transcribe/models")).data, [MODELS[2]]);
  const { file } = audioFile();
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file }), {
    code: "POLICY_MODEL_BLOCKED",
  });
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, model: "large" }), {
    code: "POLICY_MODEL_BLOCKED",
  });
  assert.equal(calls.transcribed.length, 0);
});

test("with Local off, the CLI refuses a transcription and lists no local models", async () => {
  const { bridge, calls } = createBridge(MODELS, {
    success: true,
    managed: true,
    policy: managedPolicy({ transcription: { allowedModes: ["openwhispr"] } }),
  });
  const { file } = audioFile();

  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file }), {
    code: "POLICY_LOCAL_MODE_BLOCKED",
  });
  assert.deepEqual((await call(bridge, "GET", "/v1/transcribe/models")).data, []);
  assert.equal(calls.transcribed.length, 0);
});

test("POST /v1/transcribe approves the real path and runs the app's default model", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  const result = await call(bridge, "POST", "/v1/transcribe", { path: file });

  assert.deepEqual(result, {
    data: { text: "hello from disk", provider: "whisper", model: "base" },
  });
  assert.deepEqual(calls.approved, [fs.realpathSync(file)]);
  assert.equal(calls.transcribed.length, 1);
  const { signal, ...options } = calls.transcribed[0].options;
  assert.equal(calls.transcribed[0].path, fs.realpathSync(file));
  assert.deepEqual(options, { provider: "whisper", model: "base", language: undefined });
  assert.equal(signal.aborted, false);
});

test("POST /v1/transcribe honors an explicit model and language", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  await call(bridge, "POST", "/v1/transcribe", {
    path: file,
    model: "parakeet-tdt-0.6b-v3",
    language: "de",
  });

  const { signal, ...options } = calls.transcribed[0].options;
  assert.deepEqual(options, {
    provider: "nvidia",
    model: "parakeet-tdt-0.6b-v3",
    language: "de",
  });
  assert.equal(signal.aborted, false);
});

test("POST /v1/transcribe reports silence as empty text, not an error", async () => {
  const { bridge } = createBridge();
  bridge.ipcHandlers.transcribeLocalFile = async () => ({
    success: false,
    code: "NO_SPEECH_DETECTED",
    message: "No audio detected",
  });
  const { file } = audioFile();

  const result = await call(bridge, "POST", "/v1/transcribe", { path: file });

  assert.deepEqual(result, {
    data: { text: "", provider: "whisper", model: "base", warning: "No speech detected" },
  });
});

test("POST /v1/transcribe reports a model's read failure only when that model is requested", async () => {
  const { bridge } = createBridge([
    ...MODELS,
    {
      provider: "whisper",
      model: "small",
      downloaded: false,
      code: "EACCES",
      error: "Permission denied",
    },
  ]);
  const { file } = audioFile();
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, model: "small" }), {
    code: "EACCES",
    message: /Permission denied/,
  });
  const result = await call(bridge, "POST", "/v1/transcribe", { path: file, model: "base" });
  assert.equal(result.data.model, "base");
});

test("POST /v1/transcribe refuses models that are unknown or not downloaded", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, model: "large" }), {
    code: "VALIDATION",
    message: /not downloaded/,
  });
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, model: "nope" }), {
    code: "VALIDATION",
    message: /Unknown model 'nope'. Known models: base, large, parakeet-tdt-0.6b-v3/,
  });
  assert.equal(calls.approved.length, 0);
});

test("POST /v1/transcribe explains when the app has no local model selected", async () => {
  const { bridge } = createBridge(MODELS.map((m) => ({ ...m, default: false })));
  const { file } = audioFile();

  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file }), {
    code: "VALIDATION",
    message: /No local transcription model is selected/,
  });
});

test("POST /v1/transcribe validates the path before touching anything", async () => {
  const { bridge, calls } = createBridge();
  const { dir } = audioFile();

  await assert.rejects(call(bridge, "POST", "/v1/transcribe", {}), { code: "VALIDATION" });
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: dir }), {
    code: "VALIDATION",
    message: /not a directory/,
  });
  await assert.rejects(
    call(bridge, "POST", "/v1/transcribe", { path: path.join(dir, "missing.wav") }),
    { code: "NOT_FOUND" }
  );
  assert.equal(calls.approved.length, 0);
  assert.equal(calls.transcribed.length, 0);
});

test("CLI files remain uploads even when callers request dictation; policy refusals return 403 before inference", async () => {
  const { file } = audioFile();
  for (const [snapshot, code] of [
    [
      {
        success: true,
        managed: true,
        policy: { features: { meetingRecordingEnabled: true, audioUploadEnabled: false } },
      },
      "POLICY_AUDIO_UPLOAD_DISABLED",
    ],
    [{ success: false }, "POLICY_UNRESOLVABLE"],
  ]) {
    const { bridge, calls } = createBridge(MODELS, snapshot);
    let failure;
    await assert.rejects(
      call(bridge, "POST", "/v1/transcribe", { path: file, purpose: "dictation" }),
      (error) => {
        failure = error;
        return error.code === code;
      }
    );
    assert.deepEqual(calls.approved, []);
    assert.deepEqual(calls.transcribed, []);
    const response = {
      writeHead(status) {
        this.status = status;
      },
      end(body) {
        this.body = JSON.parse(body);
      },
    };
    bridge._sendError(response, failure);
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, "forbidden");
    assert.equal(response.body.error.message, failure.message);
  }
});

test("upload revocation aborts CLI inference and suppresses a late result", async () => {
  const { bridge, policy } = createBridge();
  const { file } = audioFile();
  const entered = deferred();
  const finish = deferred();
  let signal;
  bridge.ipcHandlers.transcribeLocalFile = async (_path, options) => {
    signal = options.signal;
    entered.resolve();
    await finish.promise;
    return { success: true, text: "late transcript" };
  };
  const pending = call(bridge, "POST", "/v1/transcribe", { path: file });
  await entered.promise;
  policy.update({
    success: true,
    managed: true,
    policy: { features: { audioUploadEnabled: false } },
  });
  assert.equal(signal.aborted, true);
  finish.resolve();
  await assert.rejects(pending, { code: "POLICY_AUDIO_UPLOAD_DISABLED" });
});

test("CLI inference-mode refusals return 403", async () => {
  const { bridge } = createBridge();
  bridge.ipcHandlers.transcribeLocalFile = async () => ({
    success: false,
    code: "DEVICE_POLICY_BLOCKED",
    error: "Local inference is forbidden",
  });
  const { file } = audioFile();
  const response = {
    writeHead(status) {
      this.status = status;
    },
    end() {},
  };
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file }), (error) => {
    bridge._sendError(response, error);
    return error.code === "DEVICE_POLICY_BLOCKED";
  });
  assert.equal(response.status, 403);
});

test("GET /v1/cleanup/models lists local cleanup models and filters by llm policy", async () => {
  const { bridge } = createBridge();
  assert.deepEqual(await call(bridge, "GET", "/v1/cleanup/models"), { data: CLEANUP_MODELS });

  const { bridge: managed } = createBridge(MODELS, {
    success: true,
    managed: true,
    policy: managedPolicy({
      transcription: { allowedModes: ["local"] },
      llm: { allowedModes: ["local"], allowedLocalModels: ["qwen3.5-4b-q4_k_m"] },
    }),
  });
  assert.deepEqual((await call(managed, "GET", "/v1/cleanup/models")).data, [CLEANUP_MODELS[2]]);
});

test("POST /v1/transcribe runs optional local cleanup with default or explicit cleanupModel", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  const withDefault = await call(bridge, "POST", "/v1/transcribe", {
    path: file,
    cleanup: true,
    language: "en",
  });
  assert.deepEqual(withDefault, {
    data: {
      text: "Hello from disk.",
      rawText: "hello from disk",
      provider: "whisper",
      model: "base",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
    },
  });
  assert.equal(calls.cleaned.length, 1);
  assert.equal(calls.cleaned[0].text, "hello from disk");
  assert.equal(calls.cleaned[0].options.model, "openwhispr-text-edit-2b-v1-q4_k_m");
  assert.equal(calls.cleaned[0].options.language, "en");

  const withExplicit = await call(bridge, "POST", "/v1/transcribe", {
    path: file,
    cleanupModel: "qwen3.5-4b-q4_k_m",
  });
  assert.equal(withExplicit.data.cleanupModel, "qwen3.5-4b-q4_k_m");
  assert.equal(calls.cleaned[1].options.model, "qwen3.5-4b-q4_k_m");

  const disabled = await call(bridge, "POST", "/v1/transcribe", {
    path: file,
    cleanup: false,
    cleanupModel: "qwen3.5-4b-q4_k_m",
  });
  assert.deepEqual(disabled, {
    data: { text: "hello from disk", provider: "whisper", model: "base" },
  });
  assert.equal(calls.cleaned.length, 2);
});

test("POST /v1/transcribe validates cleanup parameters and enforces llm policy before transcribing", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, cleanup: "yes" }), {
    code: "VALIDATION",
  });
  await assert.rejects(call(bridge, "POST", "/v1/transcribe", { path: file, cleanupModel: 123 }), {
    code: "VALIDATION",
  });
  await assert.rejects(
    call(bridge, "POST", "/v1/transcribe", {
      path: file,
      cleanupModel: "openwhispr-text-edit-4b-v1-q4_k_m",
    }),
    { code: "VALIDATION", message: /Cleanup model .* is not downloaded/ }
  );
  await assert.rejects(
    call(bridge, "POST", "/v1/transcribe", { path: file, cleanupModel: "missing-llm" }),
    { code: "VALIDATION", message: /Unknown cleanup model 'missing-llm'/ }
  );
  assert.equal(calls.transcribed.length, 0);

  const { bridge: blocked, calls: blockedCalls } = createBridge(MODELS, {
    success: true,
    managed: true,
    policy: managedPolicy({
      transcription: { allowedModes: ["local"] },
      llm: { allowedModes: ["openwhispr"] },
    }),
  });
  await assert.rejects(call(blocked, "POST", "/v1/transcribe", { path: file, cleanup: true }), {
    code: "POLICY_LOCAL_MODE_BLOCKED",
  });
  assert.equal(blockedCalls.transcribed.length, 0);
});

test("POST /v1/transcribe skips cleanup on silent audio and preserves rawText on cleanup guard warning", async () => {
  const { bridge, calls } = createBridge();
  const { file } = audioFile();

  bridge.ipcHandlers.transcribeLocalFile = async () => ({
    success: false,
    code: "NO_SPEECH_DETECTED",
    message: "No audio detected",
  });
  const silent = await call(bridge, "POST", "/v1/transcribe", { path: file, cleanup: true });
  assert.deepEqual(silent, {
    data: {
      text: "",
      rawText: "",
      provider: "whisper",
      model: "base",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
      warning: "No speech detected",
    },
  });
  assert.equal(calls.cleaned.length, 0);

  bridge.ipcHandlers.transcribeLocalFile = async () => ({ success: true, text: "raw speech" });
  bridge.ipcHandlers.cleanupLocalTranscript = async () => ({
    text: "raw speech",
    warning: "AI cleanup returned nothing. The original text was kept.",
  });
  const guarded = await call(bridge, "POST", "/v1/transcribe", { path: file, cleanup: true });
  assert.deepEqual(guarded, {
    data: {
      text: "raw speech",
      rawText: "raw speech",
      provider: "whisper",
      model: "base",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
      warning: "AI cleanup returned nothing. The original text was kept.",
    },
  });
});

test("upload revocation mid-cleanup aborts cleanup inference and suppresses late result", async () => {
  const { bridge, policy } = createBridge();
  const { file } = audioFile();
  const enteredCleanup = deferred();
  const finishCleanup = deferred();
  let cleanupSignal;
  bridge.ipcHandlers.cleanupLocalTranscript = async (_text, options) => {
    cleanupSignal = options.signal;
    enteredCleanup.resolve();
    await finishCleanup.promise;
    return { text: "late cleaned transcript" };
  };

  const pending = call(bridge, "POST", "/v1/transcribe", { path: file, cleanup: true });
  await enteredCleanup.promise;
  policy.update({
    success: true,
    managed: true,
    policy: { features: { audioUploadEnabled: false } },
  });
  assert.equal(cleanupSignal.aborted, true);
  finishCleanup.resolve();
  await assert.rejects(pending, { code: "POLICY_AUDIO_UPLOAD_DISABLED" });
});
