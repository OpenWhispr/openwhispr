const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { defaultDevicePolicy } = require("../../src/helpers/managedDevicePolicy");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const listeners = new Map();
const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on() {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: (channel, handler) => listeners.set(channel, handler),
    removeHandler() {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
});

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function scenario(
  t,
  { decode, stream, online = false, vadModelPath = null, localCleanupModel = null, cleanup } = {}
) {
  const timers = new Map();
  t.mock.method(global, "setInterval", (callback) => {
    const id = { unref() {} };
    timers.set(id, callback);
    return id;
  });
  t.mock.method(global, "clearInterval", (id) => timers.delete(id));
  const calls = {
    decode: [],
    appended: [],
    shown: [],
    shownMeta: [],
    completed: [],
    held: [],
    hidden: 0,
    cleanup: [],
  };
  const target = {
    parakeetManager: {
      supportsOnlineStreaming: () => online,
      createOnlineStream: async (_model, options) => {
        calls.streamOptions = options;
        if (stream instanceof Error) throw stream;
        return stream;
      },
      transcribeLocalParakeet: async (audio, options) => {
        calls.decode.push({ audio, options });
        return decode ? decode(audio, options) : { success: true, text: "recognized" };
      },
    },
    windowManager: {
      showTranscriptionPreview: (text, meta = null) => {
        calls.shown.push(text);
        calls.shownMeta.push(meta);
      },
      appendTranscriptionPreview: (text) => calls.appended.push(text),
      completeTranscriptionPreview: (text) => calls.completed.push(text),
      holdTranscriptionPreview: (options) => calls.held.push(options),
      hideTranscriptionPreview: () => {
        calls.hidden++;
      },
    },
    _syncedLocalCleanup: localCleanupModel ? { model: localCleanupModel, prompt: undefined } : null,
    ...(cleanup
      ? {
          cleanupLocalTranscript: async (text, options) => {
            calls.cleanup.push({ text, options });
            return cleanup(text, options);
          },
        }
      : {}),
    ...(vadModelPath ? { diarizationManager: { getVadModelPath: () => vadModelPath } } : {}),
  };
  const IPCHandlers = require(handlersModulePath);
  IPCHandlers.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
  target._stopRemoteProductWork = IPCHandlers.prototype._stopRemoteProductWork.bind(target);
  target._retireDisallowedProductWork =
    IPCHandlers.prototype._retireDisallowedProductWork.bind(target);
  const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);
  const start = (model = "orukeet-v0.1.0") =>
    invoke("start-dictation-preview", {
      provider: "nvidia",
      model,
      language: "en",
      display: true,
    });
  const audio = (pcm) => {
    const chunk =
      pcm ||
      (() => {
        const buf = Buffer.alloc(1600);
        for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(8000, i);
        return buf;
      })();
    listeners.get("dictation-preview-audio")({}, chunk);
  };
  t.after(async () => {
    await invoke("dismiss-dictation-preview");
    await target._releaseLocalSpeechVad?.();
  });
  return {
    calls,
    target,
    parakeet: target.parakeetManager,
    invoke,
    start,
    audio,
    setPolicy(change) {
      const policy = defaultDevicePolicy();
      policy.transcription.allowedModes = change === "local revoked" ? ["providers"] : ["local"];
      target.managedDevicePolicy.getSnapshot = () =>
        change === "invalid"
          ? { status: "invalid", managed: true, policy: null, code: "DEVICE_POLICY_INVALID" }
          : { status: "valid", managed: true, policy, localOnly: change === "allowed update" };
      target.effectivePolicyManager.getCurrent();
    },
    failStream: (error) => calls.streamOptions.onError(error),
    tick: () => Promise.all([...timers.values()].map((callback) => callback())),
  };
}

test("offline stop skips pending preview audio while final audio still reaches transcription", async (t) => {
  const s = scenario(t);
  await s.start();
  s.audio();
  assert.deepEqual(await s.invoke("stop-dictation-preview", { flushed: true }), {
    success: true,
    streamed: false,
    text: "",
  });
  assert.equal(s.calls.decode.length, 0, "the preview tail must not compete with final decoding");
  assert.equal(s.calls.held.length, 1);
  const finalAudio = Buffer.from("the complete MediaRecorder recording, including pre-roll");
  const result = await s.invoke("transcribe-local-parakeet", finalAudio, {
    model: "orukeet-v0.1.0",
    language: "en",
  });
  assert.equal(result.text, "recognized");
  assert.equal(s.calls.decode.length, 1);
  assert.strictEqual(s.calls.decode[0].audio, finalAudio);
});

for (const change of ["stop", "invalid", "local revoked"]) {
  test(`offline preview discards late output after ${change}`, async (t) => {
    const pending = deferred();
    const s = scenario(t, { decode: () => pending.promise });
    await s.start();
    s.audio();
    const ticking = s.tick();
    assert.equal(s.calls.decode.length, 1);
    if (change === "stop") await s.invoke("stop-dictation-preview");
    else s.setPolicy(change);
    pending.resolve({ success: true, text: "late preview" });
    await ticking;
    s.audio();
    await s.tick();
    assert.equal(s.calls.decode.length, 1);
    assert.deepEqual(s.calls.appended, []);
    assert.deepEqual(s.calls.shown, [""]);
    if (change === "stop") assert.equal(s.calls.held.length, 1);
    else {
      assert.equal(s.calls.hidden, 1);
      assert.equal((await s.start()).code, "DEVICE_POLICY_BLOCKED");
    }
  });
}

test("a cancelled preview cannot append or release the next session's in-flight guard", async (t) => {
  const old = deferred();
  const current = deferred();
  let requests = 0;
  const s = scenario(t, { decode: () => (++requests === 1 ? old.promise : current.promise) });
  await s.start();
  s.audio();
  const oldTick = s.tick();
  await s.invoke("dismiss-dictation-preview");
  await s.start("parakeet-tdt-0.6b-v3");
  s.audio();
  const currentTick = s.tick();
  old.resolve({ success: true, text: "stale session" });
  await oldTick;
  s.audio();
  await s.tick();
  assert.equal(requests, 2, "old completion must not clear the current busy guard");
  assert.deepEqual(s.calls.appended, []);
  assert.deepEqual(s.calls.shown, ["", ""]);
  current.resolve({ success: true, text: "current session" });
  await currentTick;
  assert.deepEqual(s.calls.shown, ["", "", "current session"]);
  assert.deepEqual(
    s.calls.decode.map(({ options }) => options.model),
    ["orukeet-v0.1.0", "parakeet-tdt-0.6b-v3"]
  );
});

for (const change of ["stop", "invalid", "local revoked", "allowed update"]) {
  test(`online preview handles ${change}`, async (t) => {
    const sent = [];
    let finishes = 0;
    let aborts = 0;
    const s = scenario(t, {
      online: true,
      stream: {
        sendPcm16: (pcm) => sent.push(pcm),
        finish: async () => {
          finishes++;
          return { text: "complete stream" };
        },
        abort() {
          aborts++;
        },
      },
    });
    await s.start("online-model");
    s.audio();
    const blocked = change === "invalid" || change === "local revoked";
    if (change !== "stop") {
      s.setPolicy(change);
      s.audio();
      s.calls.streamOptions.onUpdate("later preview");
    }
    const result = await s.invoke("stop-dictation-preview", { flushed: true });
    assert.equal(result.streamed, !blocked);
    assert.equal(result.text, blocked ? "" : "complete stream");
    assert.equal(finishes, blocked ? 0 : 1);
    assert.equal(aborts, blocked ? 1 : 0);
    assert.equal(sent.length, change === "allowed update" ? 2 : 1);
    assert.equal(s.calls.decode.length, 0);
    assert.deepEqual(
      s.calls.shown,
      blocked
        ? [""]
        : change === "stop"
          ? ["", "complete stream"]
          : ["", "later preview", "complete stream"]
    );
    if (blocked) {
      assert.equal(s.calls.hidden, 1);
      assert.equal((await s.start("online-model")).code, "DEVICE_POLICY_BLOCKED");
    }
  });
}

test("a realtime stop hides the preview of a stream revocation already closed", async (t) => {
  const s = scenario(t);
  s.target._dictationPreviewEnabled = true;
  s.target._dictationStreaming = { disconnect: async () => ({ text: "" }) };
  s.setPolicy("invalid");
  assert.equal(s.target._dictationStreaming, null);
  assert.deepEqual(await s.invoke("dictation-realtime-stop"), { success: true, text: "" });
  assert.equal(s.calls.hidden, 1);
});

test("local-mode revocation preserves a remote dictation preview", async (t) => {
  const s = scenario(t);
  await s.invoke("update-dictation-preview", "remote partial");
  s.setPolicy("local revoked");
  assert.deepEqual(s.calls.shown, ["remote partial"]);
  assert.equal(s.calls.hidden, 0);
});

for (const [label, flushed, result] of [
  ["renderer flush failure", false, { text: "partial" }],
  ["truncated server result", true, { text: "partial", truncated: true }],
]) {
  test(`online ${label} still requires the full-recording fallback`, async (t) => {
    const s = scenario(t, {
      online: true,
      stream: {
        sendPcm16() {},
        finish: async () => result,
        abort() {},
      },
    });
    await s.start("online-model");
    assert.deepEqual(await s.invoke("stop-dictation-preview", { flushed }), {
      success: true,
      streamed: false,
      text: "partial",
    });
  });
}

test("failed online startup skips the offline preview tail and leaves final decoding enabled", async (t) => {
  const s = scenario(t, { online: true, stream: new Error("stream unavailable") });
  await s.start("online-model");
  s.audio();
  assert.deepEqual(await s.invoke("stop-dictation-preview", { flushed: true }), {
    success: true,
    streamed: false,
    text: "",
  });
  assert.equal(s.calls.decode.length, 0);
});

const blockedModel = () =>
  Object.assign(new Error("Model blocked"), { code: "POLICY_MODEL_BLOCKED" });

for (const stage of ["start", "send", "finish", "callback", "chunk"]) {
  test(`policy denial during preview ${stage} is terminal and preserves its code`, async (t) => {
    const error = blockedModel();
    const s = scenario(t, {
      online: stage !== "chunk",
      decode: async () => {
        throw error;
      },
      stream:
        stage === "start"
          ? error
          : {
              sendPcm16() {
                if (stage === "send") throw error;
              },
              finish: async () => {
                throw error;
              },
              abort() {},
            },
    });
    const started = await s.start("online-model");
    if (stage === "start") assert.equal(started.code, error.code);
    assert.doesNotThrow(() => s.audio());
    if (stage === "callback") s.failStream(error);
    if (stage === "chunk") await s.tick();
    const result = await s.invoke("stop-dictation-preview");
    assert.equal(result.success, false);
    assert.equal(result.code, error.code);
    s.audio();
    await s.tick();
    assert.equal(s.calls.decode.length, stage === "chunk" ? 1 : 0);
    assert.deepEqual(s.calls.appended, []);
  });
}

test("a refusal landing after the preview ended never reaches a later dictation", async (t) => {
  const refusal = deferred();
  const s = scenario(t, {
    online: true,
    stream: {
      sendPcm16() {},
      finish: async () => ({ text: "", truncated: false }),
      abort() {},
    },
  });
  const manager = s.parakeet;
  manager.createOnlineStream = () => refusal.promise;

  const starting = s.start("online-model");
  await s.invoke("hide-dictation-preview");
  refusal.resolve(Promise.reject(blockedModel()));
  await starting;

  assert.deepEqual(await s.invoke("stop-dictation-preview"), {
    success: true,
    streamed: false,
    text: "",
  });
});

test("a preview refusal is reported by one stop only", async (t) => {
  const s = scenario(t, { online: true, stream: blockedModel() });
  await s.start("online-model");

  assert.equal((await s.invoke("stop-dictation-preview")).code, blockedModel().code);
  assert.deepEqual(await s.invoke("stop-dictation-preview"), {
    success: true,
    streamed: false,
    text: "",
  });
});

test("local Whisper live preview sends tiered dictionary prompt and discards echo/fragment chunks without retrying", async (t) => {
  const IPCHandlers = require(handlersModulePath);
  const whisperCalls = [];
  const outcomes = [
    { success: true, text: "SpaceTerm, OpenWhispr, Parakeet" },
    { success: true, text: "OpenWhispr, " },
    { success: true, text: "Real live words. SpaceTerm, OpenWhispr." },
  ];
  const s = scenario(t);
  s.target.whisperManager = {
    transcribeLocalWhisper: async (_wav, options) => {
      whisperCalls.push(options);
      return outcomes[whisperCalls.length - 1];
    },
  };
  s.target._resolveWhisperVadOptions = () => ({ vadEnabled: false });
  s.target.databaseManager = {
    activeAccountId: "acct-1",
    getDictionary: () => ["OpenWhispr", "Parakeet"],
  };
  s.target._dictionaryHotwordHints = {
    accountId: "acct-1",
    space: ["SpaceTerm"],
    workspace: [],
    suppressedPersonal: new Set(),
  };
  s.target._getPersonalDictionarySafe = IPCHandlers.prototype._getPersonalDictionarySafe.bind(
    s.target
  );
  s.target._getDictionaryTiers = IPCHandlers.prototype._getDictionaryTiers.bind(s.target);

  await s.invoke("start-dictation-preview", {
    provider: "whisper",
    model: "turbo",
    language: "en",
    display: true,
  });

  // Chunk 1: full prompt echo -> discarded, no retry.
  s.audio();
  await s.tick();
  assert.equal(whisperCalls.length, 1);
  assert.equal(whisperCalls[0].initialPrompt, "SpaceTerm, OpenWhispr, Parakeet");
  assert.deepEqual(s.calls.appended, []);

  // Chunk 2: dangling fragment echo -> discarded, no retry.
  s.audio();
  await s.tick();
  assert.equal(whisperCalls.length, 2);
  assert.deepEqual(s.calls.appended, []);

  // Chunk 3: real speech with trailing prompt echo -> stripped and appended.
  s.audio();
  await s.tick();
  assert.equal(whisperCalls.length, 3);
  assert.deepEqual(s.calls.appended, ["Real live words."]);
});

test("update-dictation-preview ignores empty partials by default, but opens a session on { openSession: true } so short streaming takes still complete", async (t) => {
  const s = scenario(t);

  await s.invoke("update-dictation-preview", "   ");
  await s.invoke("complete-dictation-preview", { text: "Ignored without session" });
  assert.deepEqual(s.calls.shown, []);
  assert.deepEqual(s.calls.completed, []);

  await s.invoke("update-dictation-preview", "", { openSession: true });
  assert.deepEqual(s.calls.shown, [""]);

  await s.invoke("complete-dictation-preview", { text: "Short cloud take" });
  assert.deepEqual(s.calls.completed, ["Short cloud take"]);
});

test("update-dictation-preview clears an active preview session when Gemini Smart sends empty text", async (t) => {
  const s = scenario(t);

  await s.invoke("update-dictation-preview", "Hello world. Delete everything");
  assert.deepEqual(s.calls.shown, ["Hello world. Delete everything"]);

  await s.invoke("update-dictation-preview", "");
  assert.deepEqual(s.calls.shown, ["Hello world. Delete everything", ""]);
});

test("Ribbon 1 rolling preview refines active speech in place and commits on natural pause without redundant re-decode", async (t) => {
  let step = 0;
  const outputs = ["Hello", "Hello world.", "Second sentence."];
  const s = scenario(t, {
    decode: async () => ({ success: true, text: outputs[step++] || "" }),
  });

  await s.start("openwhispr-ribbon-1");

  const speechPcm = Buffer.alloc(16000 * 2 * 0.4); // 400 ms loud
  for (let i = 0; i < speechPcm.length; i += 2) speechPcm.writeInt16LE(7000, i);
  const silencePcm = Buffer.alloc(16000 * 2 * 0.7); // 700 ms silence (> 600 ms pauseCommitMs)

  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 1);
  assert.deepEqual(s.calls.shown, ["", "Hello"]);

  // Second speech chunk grows the rolling WAV and updates preview in place.
  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 2);
  assert.ok(s.calls.decode[1].audio.length > s.calls.decode[0].audio.length);
  assert.deepEqual(s.calls.shown, ["", "Hello", "Hello world."]);

  // Natural pause (> 600 ms) commits the settled utterance with zero extra decode!
  s.audio(silencePcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 2, "settled natural pause must not trigger redundant decode");

  // Staying silent triggers zero further decodes.
  s.audio(silencePcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 2);

  // Next spoken utterance starts fresh and joins onto committed text.
  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 3);
  assert.deepEqual(s.calls.shown, ["", "Hello", "Hello world.", "Hello world. Second sentence."]);
});

test("Ribbon 1 preview skips quiet 60Hz room hum above 0.002 RMS instead of hallucinating repeated chunks", async (t) => {
  const s = scenario(t, { decode: async () => ({ success: true, text: "Yeah." }) });
  await s.start("openwhispr-ribbon-1");

  const samples = 24000;
  const raw = new Float64Array(samples);
  let sumSq = 0;
  for (let i = 0; i < samples; i += 1) {
    raw[i] =
      Math.sin((2 * Math.PI * 60 * i) / 16000) + 0.5 * Math.sin((2 * Math.PI * 120 * i) / 16000);
    sumSq += raw[i] * raw[i];
  }
  const scale = 0.003 / Math.sqrt(sumSq / samples);
  const humPcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    humPcm.writeInt16LE(Math.round(raw[i] * scale * 32767), i * 2);
  }

  for (let chunk = 0; chunk < 4; chunk += 1) {
    s.audio(humPcm);
    await s.tick();
  }

  assert.equal(s.calls.decode.length, 0);
  assert.deepEqual(s.calls.shown, [""]);
  assert.deepEqual(s.calls.appended, []);
});

test("Cohere 2B uses VAD-gated non-accumulating chunks so stop never waits behind a 14s CPU window", async (t) => {
  const s = scenario(t, {
    decode: async (wav) => ({ success: true, text: `len=${wav.length}` }),
  });

  await s.invoke("start-dictation-preview", {
    provider: "cohere",
    model: "cohere-transcribe-2.0",
    language: "en",
    display: true,
  });

  s.audio();
  await s.tick();
  const firstWavLen = s.calls.decode[0].audio.length;

  s.audio();
  await s.tick();
  const secondWavLen = s.calls.decode[1].audio.length;
  assert.equal(secondWavLen, firstWavLen, "Cohere chunks must flush per tick, not accumulate");
});

test("real Silero VAD skips loud non-speech room noise in Ribbon 1 preview and final dictation speechGate while leaving direct calls untouched", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { pcm16ToWav } = require("../../src/utils/audioUtils");
  const candidates = [
    path.resolve(
      __dirname,
      "..",
      "..",
      "resources",
      "bin",
      "diarization-models",
      "silero_vad.onnx"
    ),
    path.resolve(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "Root",
      "openwhispr",
      "resources",
      "bin",
      "diarization-models",
      "silero_vad.onnx"
    ),
  ];
  const vadModelPath = candidates.find((p) => fs.existsSync(p));
  let hasOrt = false;
  try {
    require("onnxruntime-node");
    hasOrt = true;
  } catch {
    // Skip when onnxruntime-node has no binding on this platform.
  }
  if (!hasOrt || !vadModelPath) {
    t.skip("onnxruntime-node or silero_vad.onnx unavailable");
    return;
  }

  const s = scenario(t, {
    vadModelPath,
    decode: async () => ({ success: true, text: "Yeah." }),
  });
  await s.start("openwhispr-ribbon-1");

  // High-energy non-speech room rumble + sharp clicks (~0.015 RMS, high peak).
  let seed = 13 >>> 0;
  const rand = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  const samples = 24000;
  const noisePcm = Buffer.alloc(samples * 2);
  let lp = 0;
  for (let i = 0; i < samples; i += 1) {
    lp = 0.9 * lp + 0.1 * rand();
    let v = 0.04 * lp + 0.01 * Math.sin((2 * Math.PI * 60 * i) / 16000);
    if (i >= 8000 && i < 8120) v += 0.4 * Math.exp(-(i - 8000) / 20) * rand();
    noisePcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2);
  }

  for (let chunk = 0; chunk < 4; chunk += 1) {
    s.audio(noisePcm);
    await s.tick();
  }
  assert.equal(s.calls.decode.length, 0);

  // Final dictation with speechGate: true skips the non-speech WAV.
  const gatedResult = await s.invoke("transcribe-local-parakeet", pcm16ToWav(noisePcm), {
    model: "openwhispr-ribbon-1",
    language: "en",
    speechGate: true,
  });
  assert.equal(gatedResult.success, false);
  assert.equal(gatedResult.code, "NO_SPEECH_DETECTED");
  assert.equal(s.calls.decode.length, 0);

  // Direct/CLI call without speechGate still reaches parakeetManager untouched.
  const directResult = await s.invoke("transcribe-local-parakeet", pcm16ToWav(noisePcm), {
    model: "openwhispr-ribbon-1",
    language: "en",
  });
  assert.equal(directResult.success, true);
  assert.equal(s.calls.decode.length, 1);
});

test("Ribbon 1 with local 2B cleanup polishes sentences immediately on natural pause, rewrites corrections live, and aborts on stop", async (t) => {
  let decodeStep = 0;
  const decodeOutputs = [
    "The door was red period",
    "Actually wait no scratch that comma make it blue period",
  ];
  const pendingStopCleanup = deferred();
  let lastSignal = null;

  const s = scenario(t, {
    localCleanupModel: "openwhispr-text-edit-2b-v1",
    decode: async () => ({ success: true, text: decodeOutputs[decodeStep++] || "" }),
    cleanup: async (text, { signal }) => {
      lastSignal = signal;
      if (text.includes("scratch that")) {
        return pendingStopCleanup.promise;
      }
      return { text: "The door was red." };
    },
  });

  await s.start("openwhispr-ribbon-1");

  const speechPcm = Buffer.alloc(16000 * 2 * 0.4);
  for (let i = 0; i < speechPcm.length; i += 2) speechPcm.writeInt16LE(7000, i);
  const silencePcm = Buffer.alloc(16000 * 2 * 0.7);

  // Active speech streams with instant spoken punctuation (settledLength === 0).
  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.shown.at(-1), "The door was red.");
  assert.deepEqual(s.calls.shownMeta.at(-1), { settledLength: 0, cleaning: false });

  // Natural pause commits immediately (no timer wait needed!) and triggers 2B cleanup.
  s.audio(silencePcm);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(s.calls.cleanup.length, 1);
  assert.equal(s.calls.cleanup[0].options.model, "openwhispr-text-edit-2b-v1");
  assert.equal(s.calls.shown.at(-1), "The door was red.");
  assert.deepEqual(s.calls.shownMeta.at(-1), {
    settledLength: "The door was red.".length,
    cleaning: false,
  });

  // Next spoken correction streams after the settled sentence, then starts cleaning on pause.
  s.audio(speechPcm);
  await s.tick();
  assert.equal(
    s.calls.shown.at(-1),
    "The door was red. Actually wait no scratch that, make it blue."
  );
  assert.equal(s.calls.shownMeta.at(-1).settledLength, "The door was red. ".length);

  s.audio(silencePcm);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.calls.cleanup.length, 2);
  assert.equal(lastSignal.aborted, false);

  // Stopping recording immediately aborts the in-flight preview cleanup so final dictation is unblocked.
  await s.invoke("stop-dictation-preview", { showCleanup: true });
  assert.equal(lastSignal.aborted, true);
  pendingStopCleanup.resolve({ text: "The door was blue." });
  await new Promise((r) => setImmediate(r));
  assert.notEqual(s.calls.shown.at(-1), "The door was blue.");
});

test("Ribbon 1 rolling preview automatically backs off when decodes run slowly under heavy CPU/GPU load", async (t) => {
  let fakeNow = 1000;
  t.mock.method(Date, "now", () => fakeNow);

  const s = scenario(t, {
    decode: async () => {
      // Simulate a heavily loaded machine where CoreML takes 400 ms.
      fakeNow += 400;
      return { success: true, text: "Working under load" };
    },
  });
  await s.start("openwhispr-ribbon-1");

  const speechPcm = Buffer.alloc(16000 * 2 * 0.4);
  for (let i = 0; i < speechPcm.length; i += 2) speechPcm.writeInt16LE(7000, i);

  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 1);

  // 250 ms later (< 1.25 * 400 ms = 500 ms cooldown), the tick backs off cleanly.
  fakeNow += 250;
  s.audio(speechPcm);
  await s.tick();
  assert.equal(s.calls.decode.length, 1, "adaptive backpressure skips rapid tick under load");

  // Once cooldown passes (another 300 ms -> 550 ms total), decode resumes smoothly.
  fakeNow += 300;
  await s.tick();
  assert.equal(s.calls.decode.length, 2);
});
