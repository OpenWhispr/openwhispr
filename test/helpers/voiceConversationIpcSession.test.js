const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const handlers = new Map();
const listeners = new Map();
// Parakeet runs on this OS (sherpa-onnx needs macOS 15.5).
let parakeetSupported = true;
let meetingRecording = false;

class FakeVoiceWorker extends EventEmitter {
  constructor() {
    super();
    this.running = false;
    this.notified = [];
    this.configure = null;
    this.requests = [];
    // As the real worker does: its speech events name the session its turn state was reset for.
    this.turnSessionId = null;
  }
  request(method, payload) {
    if (method !== "configure") {
      this.requests.push({ method, payload });
      return Promise.resolve(payload.texts ? { queued: payload.texts.length } : {});
    }
    return new Promise((resolve, reject) => {
      this.configure = {
        resolve: () => {
          // Once loaded it isn't loaded again: a later start resets it instead.
          this.configure = null;
          this.running = true;
          this.turnSessionId = payload.sessionId ?? null;
          resolve({ smartTurn: true, loadMs: 5, sampleRate: 24000 });
        },
        reject,
      };
    });
  }
  notify(method, payload) {
    this.notified.push({ method, payload });
    if (method === "vad-reset") this.turnSessionId = payload.sessionId ?? null;
  }
  stop() {
    return new Promise((resolve) => {
      this.stopping = () => {
        this.running = false;
        this.emit("exit", { code: 0 });
        resolve();
      };
    });
  }
}
const voiceWorker = new FakeVoiceWorker();

let voiceModelsReady = true;
let nextDownloadPromise = null;
let downloadStarts = 0;
let appIsPackaged = false;

const originalLoad = Module._load;
Module._load = function loadVoiceIpcWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        get isPackaged() {
          return appIsPackaged;
        },
      },
      ipcMain: {
        handle: (channel, handler) => handlers.set(channel, handler),
        on: (channel, listener) => listeners.set(channel, listener),
      },
    };
  }
  if (request === "./debugLogger") return { info() {}, warn() {}, error() {}, debug() {} };
  if (request === "./voiceWorkerClient") return voiceWorker;
  if (request === "./voiceModels") {
    return {
      getVoiceModelStatus: () => ({
        ready: voiceModelsReady,
        missing: voiceModelsReady ? [] : ["supertonic-tts"],
        missingBytes: voiceModelsReady ? 0 : 129_000_000,
      }),
      getVoiceModelPaths: () => ({
        vad: "/models/silero_vad.onnx",
        smartTurn: "/models/smart-turn.onnx",
        supertonic: { voiceStyle: "/models/voice.bin" },
      }),
      downloadVoiceModels: (opts) => {
        downloadStarts += 1;
        return nextDownloadPromise ? nextDownloadPromise(opts) : Promise.resolve({ ready: true });
      },
    };
  }
  if (request === "./downloadUtils") {
    return {
      createDownloadSignal: () => {
        const signal = { aborted: false, onAbort: null };
        return {
          signal,
          abort: () => {
            signal.aborted = true;
            signal.onAbort?.();
          },
        };
      },
    };
  }
  if (request === "./parakeetCapability") {
    return { getParakeetCapability: () => ({ supported: parakeetSupported }) };
  }
  if (request === "../models/registryData.js") {
    const parakeetModels = {
      "parakeet-tdt-0.6b-v3": { supportedLanguages: ["en", "es", "fr", "de"] },
      "parakeet-unified-en-0.6b": { supportedLanguages: ["en"] },
    };
    const whisperModels = { base: {}, turbo: {} };
    return {
      registryData: { parakeetModels, whisperModels },
      getRunnableSpeechModel: (section, id) =>
        section === "whisperModels" ? whisperModels[id] : parakeetModels[id],
      listRunnableLocalModels: (section) =>
        Object.entries(section === "parakeetModels" ? parakeetModels : whisperModels),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { registerVoiceConversationIpc } = require("../../src/helpers/voiceConversationIpc");
Module._load = originalLoad;

const startedServers = [];
const transcriptions = [];
const whisperTranscriptions = [];
const whisperStartOptions = [];
const downloadedParakeet = new Set(["parakeet-tdt-0.6b-v3", "parakeet-unified-en-0.6b"]);
const downloadedWhisper = new Set(["base"]);
// Models the organization's local-model policy refuses.
const blockedModels = new Set();
const unavailableParakeetModels = new Set();
const localModelPolicy = {
  failure: (_scope, name) => (blockedModels.has(name) ? { code: "POLICY_MODEL_BLOCKED" } : null),
  resolve: async () => {},
};
let callWindow = null;
const voiceConversation = registerVoiceConversationIpc({
  parakeetManager: {
    localModelPolicy,
    serverManager: {
      isAvailable: (_runtime, modelName) => !unavailableParakeetModels.has(modelName),
    },
    isModelDownloaded: (name) => downloadedParakeet.has(name),
    startServer: async (model) => void startedServers.push(model),
    transcribeLocalParakeet: (_wav, options) =>
      new Promise((resolve) => transcriptions.push({ resolve, options })),
  },
  whisperManager: {
    localModelPolicy,
    isModelDownloaded: (name) => downloadedWhisper.has(name),
    // The GPU pack dictation's whisper-server runs on, which a call's warm-up keeps.
    resolveGpuStartOptions: () => ({ useCuda: true, useVulkan: false }),
    startServer: async (model, options) => {
      startedServers.push(`whisper:${model}`);
      whisperStartOptions.push(options);
    },
    transcribeLocalWhisper: (_wav, options) =>
      new Promise((resolve) => whisperTranscriptions.push({ resolve, options })),
  },
  isFromCallWindow: (event) => event.sender === callWindow,
  isMeetingRecording: () => meetingRecording,
});

function fakeRenderer() {
  const webContents = new EventEmitter();
  webContents.sent = [];
  webContents.isDestroyed = () => false;
  webContents.send = (channel, payload) => webContents.sent.push({ channel, payload });
  return webContents;
}

const start = (webContents, options = { language: "en" }) => {
  callWindow = webContents;
  return handlers.get("voice-conversation:start")({ sender: webContents }, options);
};
const stop = (sessionId) =>
  handlers.get("voice-conversation:stop")({ sender: callWindow }, sessionId);

async function startSession(options) {
  const webContents = fakeRenderer();
  const started = start(webContents, options);
  await settle();
  voiceWorker.configure?.resolve();
  await started;
  return webContents;
}

// Whether the session still takes the window's mic frames.
function hearsMic(webContents) {
  const before = voiceWorker.notified.length;
  listeners.get("voice-conversation:mic")({ sender: webContents }, new Float32Array(4));
  return voiceWorker.notified.slice(before).some(({ method }) => method === "vad-feed");
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const speak = (sessionId = voiceWorker.turnSessionId) =>
  voiceWorker.emit("speech-segment", { samples: new Float32Array(1600), sessionId });
const sentOfType = (webContents, type) =>
  webContents.sent.map(({ payload }) => payload).filter((payload) => payload.type === type);

test.beforeEach(() => {
  startedServers.length = 0;
  transcriptions.length = 0;
  whisperTranscriptions.length = 0;
  voiceWorker.notified.length = 0;
  voiceWorker.running = false;
});

test("a worker crash ends the session in main and tells the renderer", async () => {
  const webContents = await startSession();
  assert.equal(hearsMic(webContents), true);
  voiceWorker.running = false;
  voiceWorker.emit("exit", { code: 134 });

  assert.equal(webContents.sent.at(-1).payload.stage, "worker");
  // Mic frames no longer reach a worker that isn't there.
  assert.equal(hearsMic(webContents), false);
});

test("a renderer reload or crash ends the session it left behind", async () => {
  for (const event of ["did-navigate", "render-process-gone", "destroyed"]) {
    const webContents = await startSession();
    webContents.emit(event);
    assert.equal(hearsMic(webContents), false, event);
    // Ending it again (a late stop) changes nothing.
    assert.deepEqual(await stop(), { stopped: false }, event);
  }
});

test("only the call window can start a session", async () => {
  callWindow = fakeRenderer();
  await assert.rejects(
    handlers.get("voice-conversation:start")({ sender: fakeRenderer() }, { language: "en" }),
    /not-call-window/
  );
});

test("a stop during the worker load wins", async () => {
  const webContents = fakeRenderer();
  const started = start(webContents);
  await settle();
  await stop();
  voiceWorker.configure.resolve();
  await started;

  assert.equal(hearsMic(webContents), false);
  assert.deepEqual(startedServers, [], "a cancelled start doesn't warm the speech model");
});

test("a late stop naming an earlier session leaves the current one running", async () => {
  await startSession();
  await stop();
  const webContents = fakeRenderer();
  const { sessionId } = await start(webContents);

  assert.deepEqual(await stop(sessionId - 1), { stopped: false });
  assert.equal(hearsMic(webContents), true);
  assert.deepEqual(await stop(sessionId), { stopped: true });
  assert.equal(hearsMic(webContents), false);
});

test("a worker that fails to load ends the session", async () => {
  voiceWorker.running = false;
  const webContents = fakeRenderer();
  const started = start(webContents);
  await settle();
  voiceWorker.configure.reject(new Error("load failed"));

  await assert.rejects(started, /load failed/);
  assert.equal(hearsMic(webContents), false);
});

test("our own shutdown on quit ends the session without an error", async () => {
  const webContents = await startSession();
  voiceWorker.emit("exit", { code: 0 });

  assert.equal(hearsMic(webContents), false);
  assert.deepEqual(sentOfType(webContents, "error"), []);
});

test("a worker killed for a hung request tells the renderer, even when it exits with 0", async () => {
  const webContents = await startSession();
  voiceWorker.running = false;
  voiceWorker.emit("exit", { code: 0, killedForTimeout: true });

  assert.equal(hearsMic(webContents), false);
  assert.equal(sentOfType(webContents, "error")[0].stage, "worker");
});

test("turns decode one at a time, and one that finishes after its session ended is dropped", async () => {
  const webContents = await startSession();
  speak();
  speak();
  await settle();
  assert.equal(transcriptions.length, 1, "the second turn waits for the first");

  transcriptions[0].resolve({ success: true, text: "first" });
  await settle();
  assert.deepEqual(
    sentOfType(webContents, "transcript").map(({ text }) => text),
    ["first"]
  );

  await stop();
  transcriptions[1].resolve({ success: true, text: "second" });
  await settle();
  assert.equal(sentOfType(webContents, "transcript").length, 1);
});

test("what a session hears is marked with that session", async () => {
  const webContents = await startSession();
  speak();
  await settle();
  transcriptions[0].resolve({ success: true, text: "hello" });
  await settle();

  const [transcript] = sentOfType(webContents, "transcript");
  assert.equal(typeof transcript.sessionId, "number");
});

test("only the call window can cancel speech", async () => {
  callWindow = fakeRenderer();
  const other = { sender: fakeRenderer() };
  assert.deepEqual(
    await handlers.get("voice-conversation:cancel-speech")(other, { utteranceId: "u1" }),
    { cancelled: false }
  );
});

test("a transcription that fails is reported, not sent as silence", async () => {
  const webContents = await startSession();
  speak();
  await settle();
  transcriptions[0].resolve({ success: false, error: "invalid_response" });
  await settle();

  assert.deepEqual(sentOfType(webContents, "transcript"), []);
  assert.equal(sentOfType(webContents, "error")[0].stage, "stt");
});

test("a truncated command never reaches the assistant as a complete request", async () => {
  const webContents = await startSession();
  speak();
  await settle();
  transcriptions[0].resolve({ success: true, text: "Send it", warning: "truncated" });
  await settle();
  assert.deepEqual(sentOfType(webContents, "transcript"), []);
  const [failure] = sentOfType(webContents, "error");
  assert.equal(failure.stage, "stt");
  assert.equal(typeof failure.endedAt, "number");
  speak();
  await settle();
  transcriptions[1].resolve({ success: true, text: "Send it tomorrow" });
  await settle();
  assert.equal(sentOfType(webContents, "transcript")[0].text, "Send it tomorrow");
});

test("speech that transcribes to nothing is an empty transcript, not an error", async () => {
  const webContents = await startSession();
  speak();
  await settle();
  transcriptions[0].resolve({
    success: false,
    code: "NO_SPEECH_DETECTED",
    message: "No audio detected",
  });
  await settle();

  assert.deepEqual(sentOfType(webContents, "error"), []);
  assert.equal(sentOfType(webContents, "transcript")[0].text, "");
});

test("each call language is heard by a model that knows it", async () => {
  await startSession({ language: "es", preferredParakeet: "parakeet-unified-en-0.6b" });
  speak();
  await settle();
  assert.equal(transcriptions[0].options.model, "parakeet-tdt-0.6b-v3");
  await stop();

  // English keeps dictation's own model, so the shared server isn't swapped.
  await startSession({ language: "en", preferredParakeet: "parakeet-unified-en-0.6b" });
  speak();
  await settle();
  assert.equal(transcriptions[1].options.model, "parakeet-unified-en-0.6b");
  await stop();

  // No Parakeet model here knows Hindi: the downloaded Whisper model hears it.
  const webContents = await startSession({ language: "hi" });
  assert.deepEqual(startedServers.at(-1), "whisper:base");
  assert.deepEqual(whisperStartOptions.at(-1), { useCuda: true, useVulkan: false });
  speak();
  await settle();
  assert.deepEqual(whisperTranscriptions[0].options, { model: "base", language: "hi" });
  whisperTranscriptions[0].resolve({ success: true, text: "नमस्ते" });
  await settle();
  assert.equal(sentOfType(webContents, "transcript")[0].text, "नमस्ते");
  await stop();
});

test("a language no downloaded model knows is refused before the worker loads", async () => {
  downloadedWhisper.clear();
  try {
    callWindow = fakeRenderer();
    await assert.rejects(start(callWindow, { language: "hi" }), /speech-model-missing/);
    const languages = await handlers.get("voice-conversation:languages")(
      { sender: callWindow },
      {}
    );
    assert.deepEqual(
      Object.fromEntries(languages.map(({ language, engine }) => [language, engine])),
      { auto: "parakeet", en: "parakeet", hi: null, es: "parakeet", fr: "parakeet", de: "parakeet" }
    );
  } finally {
    downloadedWhisper.add("base");
  }
});

test("a model the organization blocks never hears a call, in Auto or a fixed language", async () => {
  blockedModels.add("parakeet-tdt-0.6b-v3");
  try {
    callWindow = fakeRenderer();
    const languages = await handlers.get("voice-conversation:languages")(
      { sender: callWindow },
      {}
    );
    assert.deepEqual(
      Object.fromEntries(languages.map(({ language, engine }) => [language, engine])),
      {
        auto: "parakeet",
        en: "parakeet",
        hi: "whisper",
        es: "whisper",
        fr: "whisper",
        de: "whisper",
      }
    );

    await startSession({ language: "auto", preferredParakeet: "parakeet-tdt-0.6b-v3" });
    assert.deepEqual(startedServers, ["parakeet-unified-en-0.6b"]);
    await stop();

    // Parakeet blocked while Whisper is downloaded and allowed: Auto offers Change language
    // instead of trapping the user on an org refusal.
    blockedModels.add("parakeet-unified-en-0.6b");
    assert.deepEqual(
      await handlers.get("voice-conversation:get-readiness")(
        { sender: callWindow },
        { language: "auto" }
      ),
      { ready: false, reason: "auto-model-missing" }
    );

    // Once Whisper is also blocked, Auto reports the organization refusal.
    blockedModels.add("base");
    assert.deepEqual(
      await handlers.get("voice-conversation:get-readiness")(
        { sender: callWindow },
        { language: "auto" }
      ),
      { ready: false, reason: "speech-model-refused", code: "POLICY_MODEL_BLOCKED" }
    );
  } finally {
    blockedModels.clear();
  }
});

test("a speech model the organization refuses is reported before any download", async () => {
  const parakeet = [...downloadedParakeet];
  downloadedParakeet.clear();
  downloadedWhisper.clear();
  try {
    callWindow = fakeRenderer();
    const readiness = () =>
      handlers.get("voice-conversation:get-readiness")({ sender: callWindow }, { language: "en" });
    // One model that hears English is allowed: downloading it helps.
    for (const name of ["parakeet-unified-en-0.6b", "base", "turbo"]) blockedModels.add(name);
    assert.equal((await readiness()).reason, "speech-model-missing");
    blockedModels.add("parakeet-tdt-0.6b-v3");
    assert.deepEqual(await readiness(), {
      ready: false,
      reason: "speech-model-refused",
      code: "POLICY_MODEL_BLOCKED",
    });
  } finally {
    blockedModels.clear();
    for (const name of parakeet) downloadedParakeet.add(name);
    downloadedWhisper.add("base");
  }
});

test("paused input never becomes a turn, and the pause resets turn detection", async () => {
  const webContents = fakeRenderer();
  const started = start(webContents);
  await settle();
  voiceWorker.configure?.resolve();
  const { sessionId } = await started;
  voiceWorker.notified.length = 0;
  const pause = (id, paused) =>
    handlers.get("voice-conversation:pause-input")({ sender: webContents }, id, paused);

  assert.equal(await pause(sessionId - 1, true), false, "a pause names its session");
  assert.equal(await pause(sessionId, true), true);
  assert.deepEqual(voiceWorker.notified, [{ method: "vad-reset", payload: { sessionId } }]);
  assert.equal(hearsMic(webContents), false);
  speak();
  await settle();
  assert.equal(transcriptions.length, 0, "a turn the VAD had already cut is dropped too");

  await pause(sessionId, false);
  assert.equal(hearsMic(webContents), true);
  await stop();
});

for (const stale of [
  { success: true, text: "Yes" },
  { success: false, error: "invalid_response" },
]) {
  test(`mute and reopen discard stale ${stale.success ? "speech" : "errors"} and queued segments`, async () => {
    const webContents = await startSession();
    const sessionId = voiceWorker.turnSessionId;
    const pause = (paused) =>
      handlers.get("voice-conversation:pause-input")({ sender: webContents }, sessionId, paused);
    speak();
    speak();
    await settle();
    assert.equal(transcriptions.length, 1);
    await pause(true);
    await pause(false);
    voiceWorker.emit("speech-start", { sessionId });
    speak(sessionId);
    transcriptions[0].resolve(stale);
    await settle();
    assert.equal(transcriptions.length, 1);
    assert.deepEqual(webContents.sent, []);
    voiceWorker.emit("speech-start", { sessionId: voiceWorker.turnSessionId });
    speak();
    await settle();
    transcriptions[1].resolve({ success: true, text: "No" });
    await settle();
    assert.deepEqual(
      sentOfType(webContents, "transcript").map(({ text, sessionId }) => [text, sessionId]),
      [["No", sessionId]]
    );
    assert.equal(sentOfType(webContents, "speech-start")[0].sessionId, sessionId);
    await stop();
  });
}

test("a meeting recording that starts ends the voice session and tells the renderer why", async () => {
  const webContents = await startSession();

  voiceConversation.endSessionForMeeting();

  assert.equal(hearsMic(webContents), false);
  const ended = sentOfType(webContents, "ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, "meeting");
  assert.equal(typeof ended[0].sessionId, "number");
  // With no session running it does nothing.
  voiceConversation.endSessionForMeeting();
  assert.equal(sentOfType(webContents, "ended").length, 1);
});

test("readiness checks the BYOK provider's API key in the main process", async () => {
  callWindow = fakeRenderer();
  const readiness = (provider) =>
    handlers.get("voice-conversation:get-readiness")(
      { sender: callWindow },
      { language: "en", brain: { mode: "providers", model: "m", provider } }
    );
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal((await readiness("openai")).reason, "brain-key-missing");
    process.env.OPENAI_API_KEY = "sk-test";
    assert.deepEqual(await readiness("openai"), { ready: true });
    // Custom endpoints bring their own credentials; they aren't checked here.
    assert.deepEqual(await readiness("custom"), { ready: true });
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
  }
});

test("speech is spoken with the voice, rate and language the renderer chose", async () => {
  const webContents = await startSession();
  voiceWorker.requests.length = 0;
  await handlers.get("voice-conversation:speak")(
    { sender: webContents },
    {
      utteranceId: "u",
      text: "Hola.",
      profile: { voice: "aurora", speed: 1.3, language: "es" },
    }
  );
  assert.deepEqual(voiceWorker.requests[0], {
    method: "speak",
    payload: {
      utteranceId: "u",
      text: "Hola.",
      profile: { sid: 1, speed: 1.25, lang: "es" },
    },
  });
  await stop();
});

test("prepared speech only reaches a running session's worker, and only short lines", async () => {
  callWindow = fakeRenderer();
  const prepare = (webContents, texts) =>
    handlers.get("voice-conversation:prepare-speech")(
      { sender: webContents },
      { texts, profile: { voice: "helios", speed: 1, language: "en" } }
    );
  voiceWorker.requests.length = 0;
  assert.deepEqual(await prepare(callWindow, ["One moment."]), { queued: 0 }, "no session");

  const webContents = await startSession();
  await prepare(webContents, ["One moment.", 42, "x".repeat(500)]);

  assert.deepEqual(voiceWorker.requests, [
    {
      method: "prepare-speech",
      payload: { texts: ["One moment."], profile: { sid: 5, speed: 1, lang: "en" } },
    },
  ]);
  await stop();
});

test("a language changed mid-call is heard by a model that knows it from the next turn", async () => {
  const webContents = fakeRenderer();
  const started = start(webContents, { language: "en" });
  await settle();
  voiceWorker.configure?.resolve();
  const { sessionId } = await started;
  const setLanguage = (language) =>
    handlers.get("voice-conversation:set-language")({ sender: webContents }, sessionId, {
      language,
    });

  assert.equal(await setLanguage("hi"), true);
  speak();
  await settle();
  assert.deepEqual(whisperTranscriptions.at(-1).options, { model: "base", language: "hi" });

  downloadedWhisper.clear();
  try {
    assert.equal(await setLanguage("hi"), false, "nothing here hears it: the old model stays");
  } finally {
    downloadedWhisper.add("base");
  }
  await stop();
});

test("speech the worker heard before the next call's reset never reaches that call", async () => {
  const first = fakeRenderer();
  const started = start(first);
  await settle();
  voiceWorker.configure?.resolve();
  const { sessionId: firstId } = await started;
  await stop(firstId);
  const second = await startSession();
  voiceWorker.emit("speech-start", { sessionId: firstId });
  speak(firstId);
  await settle();

  assert.equal(transcriptions.length, 0);
  assert.deepEqual(sentOfType(second, "speech-start"), []);
  speak();
  await settle();
  assert.equal(transcriptions.length, 1, "the call's own speech is still heard");
  await stop();
});

test("speech waiting to be decoded keeps the language it was spoken in", async () => {
  const webContents = fakeRenderer();
  const started = start(webContents, { language: "en" });
  await settle();
  voiceWorker.configure?.resolve();
  const { sessionId } = await started;
  speak();
  speak();
  await settle();
  await handlers.get("voice-conversation:set-language")({ sender: webContents }, sessionId, {
    language: "hi",
  });
  transcriptions[0].resolve({ success: true, text: "first" });
  await settle();

  assert.equal(
    transcriptions.length,
    2,
    "the second segment, said in English, stays with Parakeet"
  );
  assert.equal(whisperTranscriptions.length, 0);
  await stop();
});

test("a meeting that started after readiness keeps a call from opening", async () => {
  meetingRecording = true;
  try {
    callWindow = fakeRenderer();
    await assert.rejects(start(callWindow), /meeting-recording/);
    assert.equal(hearsMic(callWindow), false);
  } finally {
    meetingRecording = false;
  }
});

test("Parakeet isn't picked where the OS can't run it", async () => {
  parakeetSupported = false;
  try {
    await startSession({ language: "en" });
    assert.deepEqual(startedServers, ["whisper:base"]);
    await stop();
  } finally {
    parakeetSupported = true;
  }
});

test("Auto with only models for set languages offers another language", async () => {
  const saved = [...downloadedParakeet];
  downloadedParakeet.clear();
  try {
    callWindow = fakeRenderer();
    const readiness = (language) =>
      handlers.get("voice-conversation:get-readiness")({ sender: callWindow }, { language });
    assert.deepEqual(await readiness("auto"), { ready: false, reason: "auto-model-missing" });
    downloadedWhisper.clear();
    assert.deepEqual(await readiness("auto"), { ready: false, reason: "speech-model-missing" });
  } finally {
    for (const name of saved) downloadedParakeet.add(name);
    downloadedWhisper.add("base");
  }
});

test("restarting a call during configure reuses the load and resets turn state for the new session", async () => {
  // Force a cold worker so the first start invokes configure.
  voiceWorker.running = false;
  voiceWorker.emit("exit", { code: 0, killedForTimeout: false });
  voiceWorker.notified.length = 0;

  let configureCalls = 0;
  const origRequest = voiceWorker.request.bind(voiceWorker);
  voiceWorker.request = (method, payload) => {
    if (method === "configure") configureCalls += 1;
    return origRequest(method, payload);
  };
  try {
    const renderer = fakeRenderer();
    const first = start(renderer);
    await settle();
    assert.equal(configureCalls, 1);

    // User cancels while configure is still loading, then immediately starts Call 2.
    await stop();
    const second = start(renderer);
    await settle();
    assert.equal(configureCalls, 1, "Call 2 reuses the in-flight configure instead of racing it");

    voiceWorker.configure.resolve();
    await first;
    const secondInfo = await second;
    assert.equal(
      voiceWorker.turnSessionId,
      secondInfo.sessionId,
      "worker turn state is reset to Call 2's sessionId after shared configure finishes"
    );

    speak();
    await settle();
    assert.equal(transcriptions.length, 1, "Call 2 still hears speech");
    await stop();
  } finally {
    voiceWorker.request = origRequest;
  }
});

test("an unknown preferredWhisper never masks an organization refusal, and macOS < 15.5 Auto checks fixed-language policy before download", async () => {
  const savedParakeet = [...downloadedParakeet];
  downloadedParakeet.clear();
  downloadedWhisper.clear();
  voiceModelsReady = false;
  try {
    callWindow = fakeRenderer();
    for (const name of ["parakeet-tdt-0.6b-v3", "parakeet-unified-en-0.6b", "base", "turbo"]) {
      blockedModels.add(name);
    }
    // Unknown/retired preferredWhisper must be ignored instead of marking an allowed model.
    assert.deepEqual(
      await handlers.get("voice-conversation:get-readiness")(
        { sender: callWindow },
        { language: "en", preferredWhisper: "retired-whisper-v0" }
      ),
      { ready: false, reason: "speech-model-refused", code: "POLICY_MODEL_BLOCKED" }
    );

    // On macOS < 15.5 (Parakeet unsupported), Auto still reports org refusal before offering a download.
    parakeetSupported = false;
    assert.deepEqual(
      await handlers.get("voice-conversation:get-readiness")(
        { sender: callWindow },
        { language: "auto" }
      ),
      { ready: false, reason: "speech-model-refused", code: "POLICY_MODEL_BLOCKED" }
    );
  } finally {
    parakeetSupported = true;
    voiceModelsReady = true;
    blockedModels.clear();
    for (const name of savedParakeet) downloadedParakeet.add(name);
    downloadedWhisper.add("base");
  }
});

test("cancel-download waits for aborted cleanup before a rapid retry starts a fresh download", async () => {
  callWindow = fakeRenderer();
  downloadStarts = 0;
  let resolveFirst;
  nextDownloadPromise = ({ signal }) =>
    downloadStarts === 1
      ? new Promise((_resolve, reject) => {
          resolveFirst = () => reject(new Error(signal.aborted ? "Download cancelled" : "failed"));
        })
      : Promise.resolve({ ready: true });
  try {
    const first = handlers.get("voice-conversation:download-models")({ sender: callWindow });
    await settle();
    assert.equal(downloadStarts, 1);

    const cancelled = handlers.get("voice-conversation:cancel-download")({ sender: callWindow });
    assert.deepEqual(cancelled, { cancelled: true });

    // Retrying immediately returns a fresh promise that waits for the aborted download to unwind
    // before touching the same .tmp/archive paths.
    const secondPromise = handlers.get("voice-conversation:download-models")({
      sender: callWindow,
    });
    await settle();
    assert.equal(downloadStarts, 1, "retry waits until the aborted download finishes cleanup");

    resolveFirst();
    await assert.rejects(first, /Download cancelled/);
    const second = await secondPromise;
    assert.equal(downloadStarts, 2);
    assert.deepEqual(second, { ready: true });
  } finally {
    nextDownloadPromise = null;
  }
});

test("start and set-language await localModelPolicy.resolve() before resolving a recognizer", async () => {
  callWindow = fakeRenderer();
  const originalResolve = localModelPolicy.resolve;
  let resolved = false;
  blockedModels.add("parakeet-tdt-0.6b-v3");
  blockedModels.add("parakeet-unified-en-0.6b");
  blockedModels.add("base");
  localModelPolicy.resolve = async () => {
    resolved = true;
    blockedModels.clear();
  };
  try {
    const starting = handlers.get("voice-conversation:start")(
      { sender: callWindow },
      { language: "en" }
    );
    await settle();
    assert.equal(resolved, true);
    voiceWorker.configure?.resolve();
    const { sessionId } = await starting;

    resolved = false;
    blockedModels.add("parakeet-tdt-0.6b-v3");
    const changed = await handlers.get("voice-conversation:set-language")(
      { sender: callWindow },
      sessionId,
      { language: "es" }
    );
    assert.equal(resolved, true);
    assert.equal(changed, true);

    await handlers.get("voice-conversation:stop")({ sender: callWindow }, sessionId);
  } finally {
    localModelPolicy.resolve = originalResolve;
    blockedModels.clear();
  }
});

test("start rejects without creating a session if the call window is destroyed during policy resolution", async () => {
  const doomed = fakeRenderer();
  let destroyed = false;
  doomed.isDestroyed = () => destroyed;
  callWindow = doomed;
  const originalResolve = localModelPolicy.resolve;
  let resolvePolicy;
  localModelPolicy.resolve = () => new Promise((resolve) => (resolvePolicy = resolve));
  try {
    const starting = handlers.get("voice-conversation:start")(
      { sender: doomed },
      { language: "en" }
    );
    await settle();
    destroyed = true;
    resolvePolicy();
    await assert.rejects(starting, /not-call-window/);
    assert.equal(hearsMic(doomed), false);
    assert.equal(voiceWorker.configure, null, "destroyed window never configures worker");
  } finally {
    localModelPolicy.resolve = originalResolve;
  }
});

test("harness-enabled allows only the call window in unpackaged builds and refuses packaged builds", async () => {
  const prevEnv = process.env.OPENWHISPR_VOICE_HARNESS;
  const savedHandlers = new Map(handlers);
  const savedListeners = new Map(listeners);
  const savedWorkerListeners = new Map(
    voiceWorker.eventNames().map((name) => [name, [...voiceWorker.rawListeners(name)]])
  );
  const harnessCallWindow = fakeRenderer();
  const outsider = fakeRenderer();
  const register = () => {
    const prevLoad = Module._load;
    Module._load = function loadHarnessStub(request, parent, isMain) {
      if (request === "./voiceHarnessRunner") return { runVoiceHarness: async () => {} };
      return prevLoad.call(this, request, parent, isMain);
    };
    try {
      return registerVoiceConversationIpc({
        parakeetManager: {
          localModelPolicy,
          isModelDownloaded: () => true,
          startServer: async () => {},
          transcribeLocalParakeet: async () => ({ text: "" }),
        },
        whisperManager: {
          localModelPolicy,
          isModelDownloaded: () => true,
          resolveGpuStartOptions: () => ({}),
          startServer: async () => {},
          transcribeLocalWhisper: async () => ({ text: "" }),
        },
        isFromCallWindow: (event) => event?.sender === harnessCallWindow,
      });
    } finally {
      Module._load = prevLoad;
    }
  };
  try {
    process.env.OPENWHISPR_VOICE_HARNESS = "1";
    appIsPackaged = false;
    register();
    assert.equal(
      await handlers.get("voice-conversation:harness-enabled")({ sender: harnessCallWindow }),
      true
    );
    assert.equal(
      await handlers.get("voice-conversation:harness-enabled")({ sender: outsider }),
      false
    );
    assert.ok(listeners.has("voice-conversation:turn-report"));

    listeners.delete("voice-conversation:turn-report");
    appIsPackaged = true;
    register();
    assert.equal(
      await handlers.get("voice-conversation:harness-enabled")({ sender: harnessCallWindow }),
      false
    );
    assert.equal(listeners.has("voice-conversation:turn-report"), false);
  } finally {
    appIsPackaged = false;
    if (prevEnv === undefined) delete process.env.OPENWHISPR_VOICE_HARNESS;
    else process.env.OPENWHISPR_VOICE_HARNESS = prevEnv;
    handlers.clear();
    for (const [k, v] of savedHandlers) handlers.set(k, v);
    listeners.clear();
    for (const [k, v] of savedListeners) listeners.set(k, v);
    voiceWorker.removeAllListeners();
    for (const [name, fns] of savedWorkerListeners) {
      for (const fn of fns) voiceWorker.on(name, fn);
    }
  }
});

test("recognizer selection skips a downloaded Parakeet model whose runtime is unavailable on this platform", async () => {
  unavailableParakeetModels.add("parakeet-tdt-0.6b-v3");
  unavailableParakeetModels.add("parakeet-unified-en-0.6b");
  try {
    const webContents = fakeRenderer();
    const starting = start(webContents, {
      language: "en",
      preferredParakeet: "parakeet-tdt-0.6b-v3",
      preferredWhisper: "base",
    });
    await settle();
    voiceWorker.configure?.resolve();
    const res = await starting;
    assert.equal(startedServers.at(-1), "whisper:base");
    await stop(res.sessionId);
  } finally {
    unavailableParakeetModels.clear();
  }
});

test("a worker crash event carries the ended sessionId", async () => {
  const webContents = await startSession();
  voiceWorker.emit("exit", { code: 1, killedForTimeout: false });
  const errors = sentOfType(webContents, "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].stage, "worker");
  assert.equal(typeof errors[0].sessionId, "number");
});
