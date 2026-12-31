const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const sourceRoot = process.env.OPENWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");
const {
  SIGNED_OUT_AUTH_MOCK,
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
  installMicCaptureGlobals,
} = require(path.join(sourceRoot, "test/lib/rendererTestHarness"));

// The voice draft on the real hook: a take recorded with a fake MediaRecorder
// and transcribed through a stubbed file transcription, so what reaches the
// microphone and the transcription config can be read back. `gate` holds the
// transcription open until it resolves; `agent` mounts the agent window's
// useAgentVoice over it instead, and `annotate` the annotation overlay's
// useAnnotateVoice. `texts` are what successive takes transcribe to, and
// `recorded` is the audio a take captures ("" for none).
async function mountVoiceDraft(
  t,
  {
    settings,
    getUserMedia,
    gate = null,
    agent = false,
    annotate = false,
    admission,
    texts = [],
    recorded = "audio",
    onEmpty,
  }
) {
  const bridge = [];
  const scopes = new Set();
  let root = null;
  // After hooks run in registration order: unmount while the globals exist.
  t.after(() => root && React.act(async () => root.unmount()));
  const transcribed = [];
  const deleted = [];
  const cancelled = [];
  globalThis.__voiceDraftTranscribed = transcribed;
  globalThis.__voiceDraftGate = gate;
  globalThis.__voiceDraftTexts = [...texts];
  t.after(() => {
    delete globalThis.__voiceDraftTranscribed;
    delete globalThis.__voiceDraftGate;
    delete globalThis.__voiceDraftTexts;
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getActiveAccountScope: async () => ({ accountId: "a", authGeneration: 1 }),
        onActiveAccountScopeChanged: (listener) => {
          scopes.add(listener);
          return () => scopes.delete(listener);
        },
        saveTempAudio: async () => ({ path: "/tmp/take.webm" }),
        deleteTempAudio: async (path) => deleted.push(path),
        cancelUploadTranscription: async (id) => cancelled.push(id),
        getSystemDefaultMicrophone: async () => null,
        agentWindowSetVoiceState: async (state, attempt) => {
          bridge.push(`voice:${state}`);
          return admission ? admission(state, attempt) : true;
        },
        annotateWindowSetVoiceState: async (state) => {
          bridge.push(`voice:${state}`);
          return true;
        },
        registerCancelHotkey: async (key) => {
          bridge.push(`esc:${key}`);
          return { success: true };
        },
        unregisterCancelHotkey: async () => {
          bridge.push("esc:off");
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const { audioContexts } = installMicCaptureGlobals(t);
  const opened = [];
  const stream = await navigator.mediaDevices.getUserMedia();
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    return getUserMedia(constraints, stream);
  };
  navigator.mediaDevices.enumerateDevices = async () => [
    { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
    { kind: "audioinput", deviceId: "usb-mic", label: "USB Mic" },
  ];
  globalThis.MediaRecorder = class FakeMediaRecorder {
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(recorded ? [recorded] : []) });
      this.onstop();
    }
  };
  t.after(() => delete globalThis.MediaRecorder);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-draft-test-",
    mockModules: {
      ...SIGNED_OUT_AUTH_MOCK,
      "/services/fileTranscription": `
        export const transcribeFile = async (_path, config, _diarize, options) => {
          globalThis.__voiceDraftTranscribed.push({ ...config, requestId: options.requestId });
          const next =
            globalThis.__voiceDraftTexts.shift() ??
            (await globalThis.__voiceDraftGate) ??
            "hello there";
          if (next && typeof next === "object") return next;
          return { success: true, text: next };
        };
        export const getTranscriptionApiKey = () => "";
        export const resolveFileTranscriptionRoute = () => ({ transport: "http" });`,
      "/utils/dictationCues":
        "export const playStartCue = async () => {}; export const playStopCue = async () => {};",
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState(settings);
  const { useVoiceDraft } = await vite.ssrLoadModule("/components/chat/useVoiceDraft.ts");
  const { useAgentVoice } = await vite.ssrLoadModule("/components/agent/useAgentVoice.ts");
  const { useAnnotateVoice } = await vite.ssrLoadModule("/components/annotate/useAnnotateVoice.ts");

  const transcripts = [];
  let voice = null;
  function Harness() {
    voice = annotate
      ? useAnnotateVoice()
      : agent
        ? useAgentVoice({
            onTranscript: (text, intent) => transcripts.push(`${intent}:${text}`),
            onEmpty: () => transcripts.push("empty"),
            onError: (message) => transcripts.push(`error:${message}`),
            onMicError: (message) => transcripts.push(`mic:${message}`),
          })
        : useVoiceDraft({
            onTranscript: (text) => transcripts.push(text),
            onEmpty,
            onError: (message) => transcripts.push(`error:${message}`),
            onMicError: (message) => transcripts.push(`mic:${message}`),
          });
    return null;
  }
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  return {
    vite,
    emitScope: (scope) => scopes.forEach((listener) => listener(scope)),
    voice: () => voice,
    audioContexts,
    opened,
    transcribed,
    deleted,
    cancelled,
    transcripts,
    bridge,
    unmount: () => React.act(async () => root.unmount()).then(() => (root = null)),
  };
}

test("voice drafts discard pending acquisition and local or BYOK transcription across auth boundaries", async (t) => {
  for (const phase of ["opening", "preparing", "transcribing"])
    for (const route of ["local", "byok"])
      for (const boundary of ["account", "generation", "signout"]) {
        await t.test(`${route}/${phase}/${boundary}`, async (t) => {
          const pending = deferred();
          const h = await mountVoiceDraft(t, {
            settings: {
              ...SIGNED_IN_CLOUD,
              useLocalWhisper: route === "local",
              cloudTranscriptionMode: "byok",
              cloudTranscriptionProvider: "openai",
            },
            getUserMedia: async (_constraints, stream) =>
              phase === "opening" ? (await pending.promise, stream) : stream,
            gate: phase === "transcribing" ? pending.promise : null,
            agent: true,
          });
          if (phase === "preparing")
            globalThis.window.electronAPI.saveTempAudio = async () => {
              await pending.promise;
              return { path: "/tmp/take.webm" };
            };
          const auth = await h.vite.ssrLoadModule("/lib/authRequestContext.ts");
          await React.act(async () =>
            auth.observeAuthTokenStateEvent({ generation: 1, hasToken: true })
          );
          let opening;
          if (phase === "opening")
            await React.act(async () => {
              opening = h.voice().start();
            });
          else await recordTake(h);
          await React.act(async () => {
            if (boundary === "generation")
              auth.observeAuthTokenStateEvent({ generation: 2, hasToken: true });
            else h.emitScope(boundary === "signout" ? null : { accountId: "b", authGeneration: 1 });
            pending.resolve("previous account request");
            await settle();
          });
          if (opening) assert.equal(await opening, "failed");
          if (phase === "transcribing") {
            const id = h.transcribed[0].requestId;
            assert.ok(id, "the take received a cancellation id");
            assert.deepEqual(h.cancelled, [id]);
          }
          if (phase === "preparing") {
            assert.deepEqual(
              h.transcribed,
              [],
              "cancelled audio must not start a new transcription"
            );
            assert.deepEqual(
              h.deleted,
              ["/tmp/take.webm"],
              "abandoned temp audio is still removed"
            );
          }
          assert.deepEqual(h.transcripts, [], "old speech must never reach the current callback");
        });
      }
});

const SIGNED_IN_CLOUD = {
  isSignedIn: true,
  useLocalWhisper: false,
  cloudTranscriptionMode: "openwhispr",
  microphoneSelectionMode: "specific",
  selectedMicDeviceId: "usb-mic",
  selectedMicDeviceLabel: "USB Mic",
};

async function recordTake(harness) {
  let started;
  await React.act(async () => {
    started = await harness.voice().start();
  });
  await React.act(async () => {
    harness.voice().stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return started;
}

test("a signed-in Cloud user's take goes to OpenWhispr Cloud even where no session resolves", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.transcribed.length, 1);
  assert.equal(harness.transcribed[0].isOpenWhisprCloud, true);
  assert.deepEqual(harness.transcripts, ["hello there"]);
});

test("a take that captured no audio goes idle without reporting an empty take", async (t) => {
  const empties = [];
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    recorded: "",
    onEmpty: () => empties.push("empty"),
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.voice().status, "idle");
  assert.deepEqual(harness.transcribed, [], "nothing is sent to transcription");
  assert.deepEqual(empties, [], "the agent window shows no 'nothing heard' notice for it");
  assert.deepEqual(harness.transcripts, []);
});

// What submit collects. The promise is awaited outside act: an empty take
// settles from an effect, which act only flushes once its scope ends.
async function collectAnnotation(harness) {
  let pending;
  await React.act(async () => {
    pending = harness.voice().stopAndCollect();
    await settle();
  });
  return pending;
}

test("muting the annotation overlay keeps what was said, and submit joins every take in order", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    annotate: true,
    texts: ["move this button", "and make it blue"],
  });
  const act = (step) =>
    React.act(async () => {
      await step();
      await settle();
    });

  await act(() => harness.voice().start());
  assert.equal(harness.voice().status, "recording");
  await act(() => harness.voice().toggleMute());
  assert.equal(harness.voice().status, "idle", "muted: the first take is transcribed, not lost");
  assert.equal(harness.transcribed.length, 1);

  await act(() => harness.voice().toggleMute());
  assert.equal(harness.voice().status, "recording", "unmute starts a new take");

  const spoken = { text: "move this button and make it blue", error: null };
  assert.deepEqual(await collectAnnotation(harness), spoken);
  // A submit retried after a refused send still carries the transcript.
  assert.deepEqual(await collectAnnotation(harness), spoken);

  // A cancelled session starts the next one empty.
  await act(() => harness.voice().cancel());
  assert.deepEqual(await collectAnnotation(harness), { text: "", error: null });
});

test("an annotation take that captured no audio settles submit with nothing", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    annotate: true,
    recorded: "",
  });
  await React.act(async () => {
    await harness.voice().start();
  });
  assert.deepEqual(await collectAnnotation(harness), { text: "", error: null });
});

test("rapid mute + submit before MediaRecorder onstop settles without deadlocking", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    annotate: true,
    texts: ["align this card"],
  });
  await React.act(async () => {
    await harness.voice().start();
  });
  assert.equal(harness.voice().status, "recording");

  // Trigger mute and submit in the same tick (before MediaRecorder.onstop
  // transitions React status from "recording" to "transcribing").
  let pending;
  await React.act(async () => {
    harness.voice().toggleMute();
    pending = harness.voice().stopAndCollect();
    await settle();
  });
  assert.deepEqual(await pending, { text: "align this card", error: null });
});

test("retrying after a failed muted annotation take succeeds on submit", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    annotate: true,
    texts: [{ success: false, error: "network" }, "make it larger"],
  });
  const act = (step) =>
    React.act(async () => {
      await step();
      await settle();
    });

  await act(() => harness.voice().start());
  await act(() => harness.voice().toggleMute());
  assert.equal(harness.voice().errorKey, "agentWindow.notices.transcriptionFailed");

  await act(() => harness.voice().toggleMute());
  assert.equal(harness.voice().errorKey, null);
  assert.deepEqual(await collectAnnotation(harness), { text: "make it larger", error: null });
});

test("fast cancel + queued reopen starts recording once prior mic open finishes", async (t) => {
  const micGate = deferred();
  let calls = 0;
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: async (_constraints, stream) => {
      calls += 1;
      if (calls === 1) await micGate.promise;
      return stream;
    },
    annotate: true,
    texts: ["after reopen"],
  });

  await React.act(async () => {
    void harness.voice().start();
  });
  await React.act(async () => {
    harness.voice().cancel();
    void harness.voice().start({ queueIfBusy: true });
    micGate.resolve();
    await settle();
  });

  assert.equal(harness.voice().status, "recording");
  assert.deepEqual(await collectAnnotation(harness), { text: "after reopen", error: null });
});

test("the take records from the chosen microphone with dictation's constraints", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
  });

  await recordTake(harness);
  assert.deepEqual(harness.opened, [
    {
      audio: {
        deviceId: { exact: "usb-mic" },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
    },
  ]);
  // The level meter only reads the mic: it must not open an output device,
  // whose stream would hold Windows' audio power request (#2270).
  assert.ok(harness.audioContexts.length > 0);
  for (const context of harness.audioContexts) {
    assert.deepEqual(context.options?.sinkId, { type: "none" });
  }
});

test("a chosen microphone that won't open falls back to the default one", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (constraints, stream) => {
      if (constraints.audio.deviceId) throw new Error("OverconstrainedError");
      return stream;
    },
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.opened.length, 2);
  assert.equal(harness.opened[1].audio.deviceId, undefined);
  assert.deepEqual(harness.transcripts, ["hello there"]);
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a take can't start while the last one is still transcribing", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.voice().status, "transcribing");
  let second;
  await React.act(async () => {
    second = await harness.voice().start();
  });
  assert.equal(second, false);
  assert.equal(harness.voice().status, "transcribing");

  await React.act(async () => {
    transcription.resolve("first take");
    await settle();
  });
  assert.deepEqual(harness.transcripts, ["first take"]);
  assert.equal(harness.voice().status, "idle");
});

test("cancel abandons a transcription: its text never arrives and the next take can start", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  await recordTake(harness);
  await React.act(async () => harness.voice().cancel());
  const id = harness.transcribed[0].requestId;
  assert.ok(id);
  assert.deepEqual(harness.cancelled, [id]);
  assert.equal(harness.voice().status, "idle");

  let next;
  await React.act(async () => {
    next = await harness.voice().start();
  });
  assert.equal(next, true);

  await React.act(async () => {
    transcription.resolve("abandoned take");
    await settle();
  });
  assert.deepEqual(harness.transcripts, []);
  assert.equal(harness.voice().status, "recording", "the new take keeps recording");
});

test("unmount cancels the dispatched transcription and still removes the recorded file", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  await recordTake(harness);
  await harness.unmount();
  const id = harness.transcribed[0].requestId;
  assert.ok(id);
  assert.deepEqual(harness.cancelled, [id]);
  transcription.resolve("abandoned take");
  await settle();
  assert.deepEqual(harness.transcripts, []);
  assert.deepEqual(harness.deleted, ["/tmp/take.webm"]);
});

test("a failed voice draft setup closes the audio context and lets the next take start", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: async (_constraints, stream) => stream,
  });
  const prototype = globalThis.AudioContext.prototype;
  const close = t.mock.method(prototype, "close");
  t.mock.method(
    prototype,
    "createAnalyser",
    () => {
      throw new Error("device lost");
    },
    { times: 1 }
  );

  await React.act(async () => {
    assert.equal(await harness.voice().start(), false);
  });
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(harness.transcripts, ["mic:device lost"]);
  await React.act(async () => {
    assert.equal(await harness.voice().start(), true);
  });
  await React.act(async () => harness.voice().cancel());
  assert.equal(close.mock.callCount(), 2);
  assert.equal(harness.transcribed.length, 0);
});

test("a microphone that won't open is reported apart from a failed transcription", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: () => {
      throw new Error("NotAllowedError");
    },
  });

  let started;
  await React.act(async () => {
    started = await harness.voice().start();
  });
  assert.equal(started, false);
  assert.deepEqual(harness.transcripts, ["mic:NotAllowedError"]);
});

test("the agent's spoken requests expand snippets, like dictation", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: {
      ...SIGNED_IN_CLOUD,
      snippets: [{ trigger: "my sig", replacement: "Best, Saket" }],
    },
    getUserMedia: (_constraints, stream) => stream,
    gate: Promise.resolve("sign it with my sig"),
    agent: true,
  });

  let started;
  await React.act(async () => {
    started = await harness.voice().start();
  });
  assert.equal(started, "started");
  await React.act(async () => {
    harness.voice().stop("submit");
    await settle();
  });
  assert.deepEqual(harness.transcripts, ["submit:sign it with Best, Saket"]);
});

test("the agent's Esc belongs to a recording take, and an unmount mid-take frees the mic", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
    agent: true,
  });

  await React.act(async () => {
    await harness.voice().start();
  });
  assert.ok(harness.bridge.includes("esc:Escape"));
  // The take ends (stopped, or its track ended): Esc goes back at once.
  await React.act(async () => {
    harness.voice().stop("submit");
    await settle();
  });
  assert.equal(harness.bridge.at(-1), "voice:transcribing");
  assert.ok(harness.bridge.includes("esc:off"));

  await React.act(async () => {
    transcription.resolve("first take");
    await settle();
  });

  harness.bridge.length = 0;
  await React.act(async () => {
    await harness.voice().start();
  });
  assert.ok(harness.bridge.includes("esc:Escape"));
  await harness.unmount();
  assert.ok(harness.bridge.includes("esc:off"));
  assert.ok(harness.bridge.includes("voice:idle"), "an error screen or reload frees the mic");
});

test("a refused start leaves the transcribing take's intent alone", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
    agent: true,
  });

  await React.act(async () => {
    await harness.voice().start();
  });
  // Keyboard during a take: its text goes to the draft.
  await React.act(async () => {
    harness.voice().stop("draft");
    await settle();
  });
  let second;
  await React.act(async () => {
    second = await harness.voice().start();
  });
  assert.equal(second, "failed");

  await React.act(async () => {
    transcription.resolve("for the draft");
    await settle();
  });
  assert.deepEqual(harness.transcripts, ["draft:for the draft"]);
});

for (const phase of ["admission", "microphone", "unmount", "stop"]) {
  test(`the Agent abandons a pending ${phase} before releasing ownership`, async (t) => {
    const pending = deferred();
    let stopped = 0;
    const h = await mountVoiceDraft(t, {
      settings: SIGNED_IN_CLOUD,
      agent: true,
      admission: ["admission", "stop"].includes(phase)
        ? async (state) => {
            if (state === "recording") await pending.promise;
            return true;
          }
        : undefined,
      getUserMedia: async (_constraints, stream) => {
        stream.getTracks()[0].stop = () => {
          stopped++;
        };
        await pending.promise;
        return stream;
      },
    });
    h.bridge.length = 0;
    let starting;
    await React.act(async () => {
      starting = h.voice().start();
      await settle();
    });
    if (phase === "unmount") await h.unmount();
    else
      await React.act(async () =>
        phase === "stop" ? h.voice().stop("submit") : h.voice().cancel()
      );
    assert.equal(h.bridge.includes("voice:idle"), false, "held acquisition still owns the mic");
    await React.act(async () => {
      pending.resolve();
      await starting;
    });
    assert.equal(h.opened.length, ["admission", "stop"].includes(phase) ? 0 : 1);
    assert.ok(h.bridge.includes("voice:idle"));
    assert.equal(stopped, ["admission", "stop"].includes(phase) ? 0 : 1);
    assert.deepEqual(h.transcripts, []);
  });
}

for (const admission of [
  undefined,
  async () => false,
  async () => {
    throw Error("unavailable");
  },
]) {
  test("missing, refused or rejected Agent admission never opens capture", async (t) => {
    const h = await mountVoiceDraft(t, {
      settings: SIGNED_IN_CLOUD,
      agent: true,
      getUserMedia: (_constraints, stream) => stream,
    });
    globalThis.window.electronAPI.agentWindowSetVoiceState = admission;
    await React.act(async () => {
      assert.equal(await h.voice().start(), "refused");
    });
    assert.equal(h.opened.length, 0);
  });
}

test("the Agent streams 16 kHz PCM without inline cleanup, skips temp disk upload, and reports Cloud streaming usage", async (t) => {
  const h = await mountVoiceDraft(t, {
    settings: { ...SIGNED_IN_CLOUD, snippets: [] },
    agent: true,
    getUserMedia: (_constraints, stream) => stream,
  });

  const sentFrames = [];
  const startedOpts = [];
  const usageCalls = [];
  let stopCalls = 0;

  globalThis.AudioWorkletNode = class StreamingWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          if (msg === "stop") {
            const pcm = new Int16Array([4000, -4000, 5000, -5000]);
            this.port.onmessage?.({ data: pcm.buffer });
            this.port.onmessage?.({ data: "flushed" });
          }
        },
      };
    }
    connect() {}
    disconnect() {}
  };

  Object.assign(globalThis.window.electronAPI, {
    getSttConfig: async () => ({
      success: true,
      dictation: { mode: "streaming" },
      streamingProvider: "gemini",
      geminiPipeline: "gemma31",
    }),
    geminiStreamingStart: async (opts) => {
      startedOpts.push(opts);
      return { success: true, usedWarmConnection: true };
    },
    geminiStreamingSend: (buf) => sentFrames.push(buf.byteLength),
    geminiStreamingFinalize: async () => ({
      success: true,
      text: "summarize this screen",
      model: "gemini-3.5-transcribe-live",
      asrFinalMs: 185,
      audioBytesSent: 8,
    }),
    geminiStreamingStop: async () => {
      stopCalls += 1;
      return {
        success: true,
        text: "summarize this screen",
        model: "gemini-3.5-transcribe-live",
        audioBytesSent: 8,
      };
    },
    onGeminiPartialTranscript: () => () => {},
    onGeminiFinalTranscript: () => () => {},
    onGeminiError: () => () => {},
    onGeminiSessionEnd: () => () => {},
    cloudStreamingUsage: async (text, durationSeconds, opts) => {
      usageCalls.push({ text, durationSeconds, opts });
      return { success: true };
    },
  });

  await React.act(async () => {
    assert.equal(await h.voice().start(), "started");
    await settle();
  });
  await React.act(async () => {
    h.voice().stop("submit");
    await settle();
  });

  assert.equal(startedOpts.length, 1);
  assert.equal(startedOpts[0].provider, "gemini");
  assert.equal(startedOpts[0].pipelineOptions, undefined, "agent voice skips inline Gemma cleanup");
  assert.deepEqual(sentFrames, [8]);
  assert.equal(stopCalls, 1);
  assert.deepEqual(h.transcribed, [], "streaming take skips batch file upload");
  assert.deepEqual(h.deleted, [], "streaming take writes no temp disk file");
  assert.deepEqual(h.transcripts, ["submit:summarize this screen"]);
  assert.equal(usageCalls.length, 1);
  assert.equal(usageCalls[0].text, "summarize this screen");
  assert.equal(usageCalls[0].opts.sttProvider, "gemini");
});

test("the Agent falls back to the parallel MediaRecorder take when streaming start or socket fails", async (t) => {
  const h = await mountVoiceDraft(t, {
    settings: SIGNED_IN_CLOUD,
    agent: true,
    getUserMedia: (_constraints, stream) => stream,
  });

  globalThis.AudioWorkletNode = class StreamingWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          if (msg === "stop") this.port.onmessage?.({ data: "flushed" });
        },
      };
    }
    connect() {}
    disconnect() {}
  };

  Object.assign(globalThis.window.electronAPI, {
    getSttConfig: async () => ({
      success: true,
      dictation: { mode: "streaming" },
      streamingProvider: "gemini",
    }),
    geminiStreamingStart: async () => ({
      success: false,
      error: "Gateway unreachable",
    }),
    geminiStreamingSend: () => {},
    geminiStreamingFinalize: async () => ({ success: false }),
    geminiStreamingStop: async () => ({ success: true, text: "" }),
  });

  await React.act(async () => {
    assert.equal(await h.voice().start(), "started");
    await settle();
  });
  await React.act(async () => {
    h.voice().stop("submit");
    await settle();
  });

  assert.equal(h.transcribed.length, 1, "batch MediaRecorder fallback ran seamlessly");
  assert.deepEqual(h.transcripts, ["submit:hello there"]);
});

for (const { label, provider, adapter, model, keyField, keyValue } of [
  {
    label: "GPT-Live-Transcribe",
    provider: "openai",
    adapter: "openai-realtime",
    model: "gpt-live-transcribe",
    keyField: "openaiApiKey",
    keyValue: "sk-test",
  },
  {
    label: "ElevenLabs Scribe v3 Live",
    provider: "elevenlabs",
    adapter: "elevenlabs-realtime",
    model: "scribe_v3_live",
    keyField: "elevenlabsApiKey",
    keyValue: "xi-test",
  },
]) {
  test(`the Agent streams BYOK ${label} with a scoped capture ID and falls back on failed commit`, async (t) => {
    for (const finalStatus of ["completed", "failed"]) {
      await t.test(finalStatus, async (t) => {
        const h = await mountVoiceDraft(t, {
          settings: {
            ...SIGNED_IN_CLOUD,
            isSignedIn: false,
            cloudTranscriptionMode: "byok",
            cloudTranscriptionProvider: provider,
            cloudTranscriptionModel: model,
            [keyField]: keyValue,
          },
          agent: true,
          getUserMedia: (_constraints, stream) => stream,
        });

        const events = [];
        let onPartial;
        globalThis.AudioWorkletNode = class StreamingWorkletNode {
          constructor() {
            this.port = {
              onmessage: null,
              postMessage: (msg) => {
                if (msg === "stop") {
                  const pcm = new Int16Array([4000, -4000, 5000, -5000]);
                  this.port.onmessage?.({ data: pcm.buffer });
                  this.port.onmessage?.({ data: "flushed" });
                }
              },
            };
          }
          connect() {}
          disconnect() {}
        };

        Object.assign(globalThis.window.electronAPI, {
          dictationRealtimeStart: async (opts) => {
            events.push(["start", opts.provider, opts.mode, opts.model, opts.liveCaptureId]);
            return { success: true };
          },
          dictationRealtimeSend: (buf, captureId) => {
            events.push(["send", buf.byteLength, captureId]);
          },
          dictationRealtimeStop: async (captureId) => {
            events.push(["stop", captureId]);
            return {
              success: finalStatus === "completed",
              finalStatus,
              text: finalStatus === "completed" ? "draft from live commit" : "",
              model,
            };
          },
          dictationRealtimeAbort: async (captureId) => {
            events.push(["abort", captureId]);
            return { success: true };
          },
          onDictationRealtimePartial: (cb) => {
            onPartial = cb;
            return () => {};
          },
          onDictationRealtimeFinal: () => () => {},
          onDictationRealtimeError: () => () => {},
          onDictationRealtimeSessionEnd: () => () => {},
        });

        await React.act(async () => {
          assert.equal(await h.voice().start(), "started");
          await settle();
        });
        onPartial?.("incomplete partial");
        await React.act(async () => {
          h.voice().stop("submit");
          await settle();
        });

        const captureId = events[0]?.[4];
        assert.equal(typeof captureId, "string");
        assert.ok(captureId.length > 0);
        assert.deepEqual(events, [
          ["start", adapter, "byok", model, captureId],
          ["send", 8, captureId],
          ["stop", captureId],
        ]);
        if (finalStatus === "completed") {
          assert.deepEqual(h.transcribed, []);
          assert.deepEqual(h.transcripts, ["submit:draft from live commit"]);
        } else {
          assert.equal(
            h.transcribed.length,
            1,
            "failed commit falls back to MediaRecorder, not partial"
          );
          assert.deepEqual(h.transcripts, ["submit:hello there"]);
        }
      });
    }
  });
}
