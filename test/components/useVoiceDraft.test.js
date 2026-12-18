const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const sourceRoot = process.env.LOCALWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
  installMicCaptureGlobals,
} = require(path.join(sourceRoot, "test/lib/rendererTestHarness"));

// The voice draft on the real hook: a take recorded with a fake MediaRecorder
// and transcribed through a stubbed file transcription, so what reaches the
// microphone and the transcription config can be read back. `gate` holds the
// transcription open until it resolves; `agent` mounts the agent window's
// useAgentVoice over it instead.
async function mountVoiceDraft(
  t,
  { settings, getUserMedia, gate = null, agent = false, admission }
) {
  const bridge = [];
  let root = null;
  // After hooks run in registration order: unmount while the globals exist.
  t.after(() => root && React.act(async () => root.unmount()));
  const transcribed = [];
  const deleted = [];
  const cancelled = [];
  globalThis.__voiceDraftTranscribed = transcribed;
  globalThis.__voiceDraftGate = gate;
  t.after(() => {
    delete globalThis.__voiceDraftTranscribed;
    delete globalThis.__voiceDraftGate;
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        saveTempAudio: async () => ({ path: "/tmp/take.webm" }),
        deleteTempAudio: async (path) => deleted.push(path),
        cancelUploadTranscription: async (id) => cancelled.push(id),
        getSystemDefaultMicrophone: async () => null,
        agentWindowSetVoiceState: async (state, attempt) => {
          bridge.push(`voice:${state}`);
          return admission ? admission(state, attempt) : true;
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
  installMicCaptureGlobals(t);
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
      this.ondataavailable({ data: new Blob(["audio"]) });
      this.onstop();
    }
  };
  t.after(() => delete globalThis.MediaRecorder);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-draft-test-",
    mockModules: {
      "/services/fileTranscription": `
        export const transcribeFile = async (_path, config, _diarize, options) => {
          globalThis.__voiceDraftTranscribed.push({ ...config, requestId: options.requestId });
          const text = (await globalThis.__voiceDraftGate) ?? "hello there";
          return { success: true, text };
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

  const transcripts = [];
  let voice = null;
  function Harness() {
    voice = agent
      ? useAgentVoice({
          onTranscript: (text, intent) => transcripts.push(`${intent}:${text}`),
          onEmpty: () => transcripts.push("empty"),
          onError: (message) => transcripts.push(`error:${message}`),
          onMicError: (message) => transcripts.push(`mic:${message}`),
        })
      : useVoiceDraft({
          onTranscript: (text) => transcripts.push(text),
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
    voice: () => voice,
    opened,
    transcribed,
    deleted,
    cancelled,
    transcripts,
    bridge,
    unmount: () => React.act(async () => root.unmount()).then(() => (root = null)),
  };
}

const BYOK_TAKE = {
  useLocalWhisper: false,
  cloudTranscriptionMode: "byok",
  cloudTranscriptionProvider: "openai",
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

test("the take records from the chosen microphone with dictation's constraints", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: BYOK_TAKE,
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
});

test("a chosen microphone that won't open falls back to the default one", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: BYOK_TAKE,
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
    settings: BYOK_TAKE,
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
    settings: BYOK_TAKE,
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
    settings: BYOK_TAKE,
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

test("a microphone that won't open is reported apart from a failed transcription", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: BYOK_TAKE,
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
      ...BYOK_TAKE,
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
    settings: BYOK_TAKE,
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
    settings: BYOK_TAKE,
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
      settings: BYOK_TAKE,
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
      settings: BYOK_TAKE,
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
            ...BYOK_TAKE,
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
