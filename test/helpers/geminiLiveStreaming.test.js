const test = require("node:test");
const assert = require("node:assert/strict");
const { WebSocket, WebSocketServer } = require("ws");

const {
  GeminiLiveStreaming,
  buildGeminiLiveUrl,
  closeFrameError,
  isAllowedGeminiGatewayUrl,
  resolveGeminiLiveModel,
  GEMINI_GATEWAY_PROTOCOL,
  MAX_MEETING_COMPLETED_SEGMENTS,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
  GATEWAY_MEETING_PREEMPT_MS,
  LIVE_CLIENT_INACTIVITY_TIMEOUT_MS,
  DIRECT_WARM_SOCKET_IDLE_MS,
  GO_AWAY_FORCE_ROTATE_LEAD_MS,
  MAX_DROPPED_SESSION_RECOVERIES,
  ROTATION_BUFFER_SECONDS,
} = require("../../src/helpers/geminiLiveStreaming");
const { computePcm16Rms } = require("../../src/utils/audioUtils");
const { PcmResampler } = require("../../src/helpers/pcmResampler");
const { sendMeetingStreamingAudio } = require("../../src/helpers/meetingStreamingProviders");

const FRAME = Buffer.alloc(1600); // one 50ms worklet frame at 16kHz s16le (silence)
const LOUD_FRAME = Buffer.alloc(1600, 0x20); // same frame at speech level (~0.25 RMS)

// Loopback Live server. `script(socket, message)` reacts to each client
// message; the default answers `setup` with setupComplete, like the real one.
async function withServer(run, script) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const received = [];
  const urls = [];
  const reply = script || ((socket) => socket.send(JSON.stringify({ setupComplete: {} })));

  server.on("connection", (socket, request) => {
    urls.push(request.url);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      received.push(message);
      reply(socket, message, urls.length);
    });
  });

  const streaming = new GeminiLiveStreaming();
  streaming.buildWebSocketUrl = ({ token }) =>
    `ws://127.0.0.1:${server.address().port}/?t=${token}`;

  try {
    await run({ streaming, received, urls });
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
}

const audioFrames = (received) => received.filter((message) => message.realtimeInput?.audio);

test("live registry IDs reach the Gemini setup message while managed models stay fixed", async (t) => {
  const store = require("../../src/models/registryData.js");
  const old = store.getRegistrySnapshot();
  const next = structuredClone(old.data);
  next.transcriptionProviders
    .find((provider) => provider.id === "gemini")
    .models.push({
      id: "registry-google-live",
      name: "New Google model",
      description: "Fixture",
      streaming: true,
    });
  t.after(() =>
    store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 2 })
  );
  store.replaceRegistryData({ data: next, manifestVersion: old.manifestVersion + 1 });
  await withServer(async ({ streaming, received }) => {
    await streaming.connect({ token: "key", mode: "byok", model: "registry-google-live" });
    assert.equal(received[0].setup.model, "models/registry-google-live");
    assert.equal(streaming.currentModel, "registry-google-live");
    assert.equal(
      streaming.buildSetupMessage({ mode: "openwhispr", model: "registry-google-live" }).setup
        .model,
      "models/gemini-3.5-transcribe-live"
    );
  });
});

test("url: the two Live methods are auth-disjoint and pinned per mode", () => {
  assert.equal(
    buildGeminiLiveUrl({ mode: "byok", token: "AI-KEY" }),
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AI-KEY"
  );
  assert.equal(
    buildGeminiLiveUrl({ mode: "openwhispr", token: "auth_tokens/abc" }),
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens/abc"
  );
});

test("setup: the custom dictionary always ships; a language only when chosen", () => {
  const streaming = new GeminiLiveStreaming();

  assert.deepEqual(streaming.buildSetupMessage({ keyterms: ["OpenWhispr", " ", ""] }), {
    setup: {
      model: "models/gemini-3.5-transcribe-live",
      generationConfig: { responseModalities: ["TEXT"] },
      inputAudioTranscription: { mode: "VERBATIM", customVocabulary: ["OpenWhispr"] },
    },
  });

  assert.deepEqual(
    streaming.buildSetupMessage({
      mode: "byok",
      model: "gemini-next",
      language: "en",
      keyterms: [],
    }),
    {
      setup: {
        model: "models/gemini-next",
        generationConfig: { responseModalities: ["TEXT"] },
        inputAudioTranscription: { mode: "VERBATIM", languageCodes: ["en"] },
      },
    }
  );

  const many = streaming.buildSetupMessage({
    keyterms: Array.from({ length: 150 }, (_, i) => `term-${i}`),
  });
  assert.equal(many.setup.inputAudioTranscription.customVocabulary.length, 100);
  assert.equal(many.setup.inputAudioTranscription.customVocabulary[0], "term-50");
  assert.equal(many.setup.inputAudioTranscription.customVocabulary[99], "term-149");
});

test("connect resolves on setupComplete, not on socket open", async () => {
  await withServer(
    async ({ streaming, received }) => {
      streaming.beginConnecting();
      // Frames from the token-fetch / handshake window are buffered, not sent.
      assert.equal(streaming.sendAudio(FRAME), false);

      const connected = streaming.connect({ token: "t", mode: "byok", keyterms: ["OpenWhispr"] });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(streaming.isConnected, false, "open alone must not mark the session ready");
      assert.equal(streaming.sendAudio(FRAME), false);

      await connected;
      assert.equal(streaming.isConnected, true);
      assert.deepEqual(received[0].setup.inputAudioTranscription, {
        mode: "VERBATIM",
        customVocabulary: ["OpenWhispr"],
      });
    },
    (socket, message) => {
      if (!message.setup) return;
      setTimeout(() => socket.send(JSON.stringify({ setupComplete: {} })), 60);
    }
  );
});

test("connect rejects when the socket drops before setupComplete", async () => {
  await withServer(
    async ({ streaming }) => {
      await assert.rejects(
        streaming.connect({ token: "t", mode: "byok" }),
        /closed before ready \(code: 1006\)/
      );
      assert.equal(streaming.isConnected, false);
    },
    (socket) => socket.terminate()
  );
});

test("audio: buffered frames flush in order, then stream as base64 PCM frames", async () => {
  await withServer(async ({ streaming, received }) => {
    streaming.beginConnecting();
    const first = Buffer.alloc(1600, 1);
    const second = Buffer.alloc(1600, 2);
    streaming.sendAudio(first);
    streaming.sendAudio(second);

    await streaming.connect({ token: "t", mode: "byok" });
    const live = Buffer.alloc(1600, 3);
    assert.equal(streaming.sendAudio(live), true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const frames = audioFrames(received);
    assert.deepEqual(
      frames.map((frame) => frame.realtimeInput.audio.mimeType),
      ["audio/pcm;rate=16000", "audio/pcm;rate=16000", "audio/pcm;rate=16000"]
    );
    assert.deepEqual(
      frames.map((frame) => Buffer.from(frame.realtimeInput.audio.data, "base64")[0]),
      [1, 2, 3]
    );
    assert.equal(streaming.audioBytesSent, 4800);
  });
});

test("audio: a dictation shorter than the handshake still reaches the wire", async () => {
  await withServer(async ({ streaming, received }) => {
    // Every frame arrives before setupComplete and no frame follows it, so the
    // only drain opportunity is readiness itself.
    streaming.beginConnecting();
    streaming.sendAudio(Buffer.alloc(1600, 7));
    streaming.sendAudio(Buffer.alloc(1600, 8));

    await streaming.connect({ token: "t", mode: "byok" });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(
      audioFrames(received).map(
        (frame) => Buffer.from(frame.realtimeInput.audio.data, "base64")[0]
      ),
      [7, 8]
    );
    assert.equal(streaming.audioBytesSent, 3200);

    await streaming.disconnect();
    assert.equal(
      received.filter((message) => message.realtimeInput?.audioStreamEnd).length,
      1,
      "the turn must still be closed"
    );
  });
});

test("setup: a non-Gemini model id never reaches the wire", async () => {
  const streaming = new GeminiLiveStreaming();
  // Managed dictation carries the BYOK default, which is an OpenAI id.
  assert.equal(
    streaming.buildSetupMessage({ model: "gpt-4o-mini-transcribe" }).setup.model,
    "models/gemini-3.5-transcribe-live"
  );
  assert.equal(
    streaming.buildSetupMessage({ model: "gemini-3.5-transcribe-live" }).setup.model,
    "models/gemini-3.5-transcribe-live"
  );
  assert.equal(
    streaming.buildSetupMessage({ mode: "openwhispr", model: "gemini-transcribe-live-1" }).setup
      .model,
    "models/gemini-transcribe-live-1"
  );
  // Direct ephemeral-token fallback: server-returned resolvedModel overrides stale client model.
  assert.equal(
    streaming.buildSetupMessage({
      mode: "openwhispr",
      model: "gemini-3.5-transcribe-live",
      resolvedModel: "gemini-transcribe-live-1",
    }).setup.model,
    "models/gemini-transcribe-live-1"
  );
  // Batch Gemini IDs and non-Gemini gateway backend IDs never leak into Live setup.model.
  for (const invalidLiveId of [
    "gemini-3.5-transcribe",
    "gemini-transcribe-1",
    "MAI-Transcribe-2-Streaming",
  ]) {
    assert.equal(
      resolveGeminiLiveModel({ mode: "openwhispr", resolvedModel: invalidLiveId }),
      "gemini-3.5-transcribe-live"
    );
  }
});

test("managed direct ephemeral token connect sends server-returned gemini-transcribe-live-1 in setup", async () => {
  await withServer(async ({ streaming, received }) => {
    await streaming.connect({
      token: "auth_tokens/ephemeral-live1",
      mode: "openwhispr",
      model: "gemini-3.5-transcribe-live",
      resolvedModel: "gemini-transcribe-live-1",
    });
    assert.equal(received[0].setup.model, "models/gemini-transcribe-live-1");
    assert.equal(streaming.currentModel, "gemini-transcribe-live-1");
  });
});

test("audio: cold-start buffering is bounded at three seconds of PCM", async () => {
  const streaming = new GeminiLiveStreaming();
  streaming.beginConnecting();
  for (let i = 0; i < 100; i++) streaming.sendAudio(Buffer.alloc(1600));
  assert.equal(streaming.coldStartBufferSize, 96000);
});

test("characterization: the worklet's flush sentinel is never sent as audio", async () => {
  await withServer(async ({ streaming, received }) => {
    await streaming.connect({ token: "t", mode: "byok" });
    assert.equal(streaming.sendAudio(Buffer.from("flushed")), false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(audioFrames(received).length, 0);
    assert.equal(streaming.audioBytesSent, 0);
  });
});

test("transcripts: partials replace, finals accumulate", async () => {
  await withServer(
    async ({ streaming }) => {
      const partials = [];
      const finals = [];
      streaming.onPartialTranscript = (text) => partials.push(text);
      streaming.onFinalTranscript = (text) => finals.push(text);

      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Partials are revised, not appended to — casing included.
      assert.deepEqual(partials, ["The quick brown", "the quick brown fox"]);
      assert.deepEqual(finals, [
        "The quick brown fox.",
        "The quick brown fox. OpenWhispr transcription test.",
      ]);
      assert.equal(
        streaming.getFullTranscript(),
        "The quick brown fox. OpenWhispr transcription test."
      );
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audio) return;
      for (const text of ["The quick brown", "the quick brown fox"]) {
        socket.send(JSON.stringify({ serverContent: { interimInputTranscription: { text } } }));
      }
      socket.send(
        JSON.stringify({ serverContent: { inputTranscription: { text: "The quick brown fox." } } })
      );
      socket.send(
        JSON.stringify({
          serverContent: { inputTranscription: { text: "OpenWhispr transcription test." } },
        })
      );
    }
  );
});

test("zh-TW finals that arrive per character keep the characters together (#3196)", async () => {
  await withServer(
    async ({ streaming }) => {
      const finals = [];
      streaming.onFinalTranscript = (text) => finals.push(text);

      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // A slow speaker makes the server close a turn per character, and the
      // client must not turn each turn boundary into a space inside a word.
      assert.equal(
        streaming.getFullTranscript(),
        "現在語音識別的速度真是快到沒朋友。 Gemini 3.5 很快"
      );
      assert.equal(finals.at(-1), "現在語音識別的速度真是快到沒朋友。 Gemini 3.5 很快");
      assert.ok(!/現 在/.test(finals.at(-1)), finals.at(-1));
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audio) return;
      for (const text of [..."現在語音識別的速度真是快到沒朋友。"]) {
        socket.send(JSON.stringify({ serverContent: { inputTranscription: { text } } }));
      }
      socket.send(
        JSON.stringify({ serverContent: { inputTranscription: { text: "Gemini 3.5 很快" } } })
      );
    }
  );
});

test("disconnect sends audioStreamEnd once and waits for the end of the turn", async () => {
  await withServer(
    async ({ streaming, received }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);

      // The stop sequence calls finalize(), waits for the text to settle, then
      // stops — so disconnect must not send audioStreamEnd a second time.
      assert.equal(streaming.finalize(), true);
      assert.equal(streaming.finalize(), false, "audioStreamEnd must not be sent twice");
      await new Promise((resolve) => setTimeout(resolve, 40));

      const result = await streaming.disconnect();
      assert.equal(result.text, "The quick brown fox.");
      assert.equal(received.filter((m) => m.realtimeInput?.audioStreamEnd).length, 1);
      // The transcript is handed over, not kept for the next session.
      assert.equal(streaming.getFullTranscript(), "");
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audioStreamEnd) return;
      socket.send(
        JSON.stringify({ serverContent: { inputTranscription: { text: "The quick brown fox." } } })
      );
      socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
    }
  );
});

test("disconnect still waits for the final when finalize() already closed the turn", async () => {
  await withServer(
    async ({ streaming, received }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);

      // The stop sequence finalizes, then stops as soon as its own wait gives
      // up — disconnect must not treat the sent audioStreamEnd as "answered".
      assert.equal(streaming.finalize(), true);
      const result = await streaming.disconnect();

      assert.equal(result.text, "the slow final");
      assert.equal(received.filter((m) => m.realtimeInput?.audioStreamEnd).length, 1);
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audioStreamEnd) return;
      setTimeout(() => {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "the slow final" } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }, 120);
    }
  );
});

test("disconnect spends only what is left of the budget since audioStreamEnd", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.finalize(), true);
      // The renderer already waited out the whole budget on its side.
      streaming._audioStreamEndSentAt -= 10000;
      const start = Date.now();
      const result = await streaming.disconnect();

      assert.equal(result.text, "already here");
      assert.ok(Date.now() - start < 500, "must not re-spend the budget");
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (message.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "already here" } } })
        );
      }
    }
  );
});

test("a turn the server closed before the hotkey release answers the stop immediately", async () => {
  await withServer(
    async ({ streaming, received }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Trailing silence let the server finalize on its own; nothing more will come.
      assert.equal(streaming._turnEnded, true);
      // Room-noise frames keep arriving until the hotkey is released; they are not speech.
      streaming.sendAudio(FRAME);
      assert.equal(streaming._turnEnded, true);

      const startedAt = Date.now();
      assert.deepEqual(await streaming.disconnect(), { text: "already final" });
      assert.ok(Date.now() - startedAt < 500, "must not wait out the budget for a second turn end");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        received.filter((message) => message.realtimeInput?.audioStreamEnd).length,
        1,
        "the stream is still closed cleanly"
      );
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (message.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "already final" } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    }
  );
});

test("speech after a closed turn reopens it, so the stop waits for the last turn", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(Buffer.alloc(1600, 1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(streaming._turnEnded, true);

      // The user keeps talking: a speech-level frame reopens the turn and the stop must wait.
      streaming.sendAudio(LOUD_FRAME);
      assert.equal(streaming._turnEnded, false);

      assert.deepEqual(await streaming.disconnect(), { text: "first segment last words" });
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      const audio = message.realtimeInput?.audio;
      if (audio && Buffer.from(audio.data, "base64")[0] !== LOUD_FRAME[0]) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "first segment" } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (message.realtimeInput?.audioStreamEnd) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "last words" } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    }
  );
});

test("disconnect returns the accumulated text when the turn never ends cleanly", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 30));

      // No generationComplete: the socket dies instead, which must release the
      // finalization wait rather than burn its whole budget.
      assert.deepEqual(await streaming.disconnect(), { text: "partial turn" });
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (message.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "partial turn" } } })
        );
      }
      if (message.realtimeInput?.audioStreamEnd) socket.close(1000, "");
    }
  );
});

// 1007 is a malformed credential, 1008 a revoked or deleted one. The reason is
// truncated by the server and is never part of the user-facing message.
for (const [code, reason] of [
  [1007, "API key not valid. Please pass a valid API key."],
  [1008, "Requested entity was not found."],
]) {
  test(`errors: a ${code} close frame becomes the coded, fixable key error`, async () => {
    await withServer(
      async ({ streaming }) => {
        await assert.rejects(
          streaming.connect({ token: "nope", mode: "byok" }),
          (err) =>
            err.code === "INVALID_KEY" &&
            /Check your key in Settings/.test(err.message) &&
            !err.message.includes(reason)
        );
      },
      (socket) => socket.close(code, reason)
    );
  });
}

test("disconnect keeps a last turn the server never finalized", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.finalize(), true);
      streaming._audioStreamEndSentAt -= 10000;

      // An earlier turn was finalized; the last one only ever had a partial.
      assert.deepEqual(await streaming.disconnect(), {
        text: "Turn one. Turn two is still open",
      });
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audio) return;
      socket.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Turn one." } } }));
      socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      socket.send(
        JSON.stringify({
          serverContent: { interimInputTranscription: { text: "Turn two is still open" } },
        })
      );
    }
  );
});

test("a partial that restates the finalized turns adds only the open turn", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.getFullTranscript(), "Turn one. Turn two. Turn three");
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audio) return;
      for (const text of ["Turn one.", "Turn two."]) {
        socket.send(JSON.stringify({ serverContent: { inputTranscription: { text } } }));
      }
      // Real Live sessions sometimes repeat every finalized turn, unspaced.
      socket.send(
        JSON.stringify({
          serverContent: { interimInputTranscription: { text: "Turn one.Turn two.Turn three" } },
        })
      );
    }
  );
});

test("errors: a spent managed token is re-minted once and the session survives", async () => {
  await withServer(
    async ({ streaming, urls }) => {
      await streaming.connect({
        token: "auth_tokens/spent",
        mode: "openwhispr",
        refreshToken: async () => "auth_tokens/fresh",
      });
      assert.equal(streaming.isConnected, true);
      assert.deepEqual(urls, ["/?t=auth_tokens/spent", "/?t=auth_tokens/fresh"]);
    },
    (socket, _message, connectionCount) => {
      if (connectionCount === 1) {
        socket.close(1011, "Token has been used too many times");
        return;
      }
      socket.send(JSON.stringify({ setupComplete: {} }));
    }
  );
});

test("errors: byok never retries a 1011 close (there is no token to re-mint)", async () => {
  await withServer(
    async ({ streaming, urls }) => {
      await assert.rejects(
        streaming.connect({
          token: "key",
          mode: "byok",
          refreshToken: async () => "unused",
        }),
        (err) => err.code === "AUTH_EXPIRED"
      );
      assert.equal(urls.length, 1);
    },
    (socket) => socket.close(1011, "Token has expired")
  );
});

// A managed dictation's capture fails over to the Cloud batch upload, so its
// client reports the drop instead of reconnecting (BYOK reconnects, below).
test("a managed dictation's unexpected close hands the transcript over and reports the loss once", async () => {
  await withServer(
    async ({ streaming, urls }) => {
      const errors = [];
      const sessionEnds = [];
      streaming.onError = (err) => errors.push(err.message);
      streaming.onSessionEnd = (data) => sessionEnds.push(data);

      await streaming.connect({ token: "t", mode: "openwhispr" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // The open turn's partial is handed over with the finalized text.
      assert.deepEqual(sessionEnds, [{ text: "half a sentence and the rest" }]);
      // Distinct from the pre-ready failure, and without the raw server reason.
      assert.deepEqual(errors, ["Connection lost (code: 1011)"]);
      assert.equal(streaming.isConnected, false);
      assert.equal(urls.length, 1, "a managed dictation never reconnects in place");
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (!message.realtimeInput?.audio) return;
      socket.send(
        JSON.stringify({ serverContent: { inputTranscription: { text: "half a sentence" } } })
      );
      socket.send(
        JSON.stringify({ serverContent: { interimInputTranscription: { text: "and the rest" } } })
      );
      setTimeout(() => socket.close(1011, "Token has expired"), 10);
    }
  );
});

test("a transient hotkey click after a completed turn settles in ~450ms instead of stalling 3s", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(Buffer.alloc(1600, 1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(streaming._turnEnded, true);

      // Single 50ms mechanical key-up click reopens _turnEnded with no speech behind it.
      streaming.sendAudio(LOUD_FRAME);
      assert.equal(streaming._turnEnded, false);

      const start = Date.now();
      const result = await streaming.disconnect();
      const elapsed = Date.now() - start;
      assert.deepEqual(result, { text: "completed before click" });
      assert.ok(elapsed < 900, `expected early settle (<900ms), got ${elapsed}ms`);
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      const audio = message.realtimeInput?.audio;
      if (audio && Buffer.from(audio.data, "base64")[0] === 1) {
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "completed before click" } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      // Server emits nothing after the transient click + audioStreamEnd.
    }
  );
});

test("sustained post-pause speech (>=3 loud frames) keeps the full turn budget beyond 450ms", async () => {
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(Buffer.alloc(1600, 1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(streaming._turnEnded, true);

      // Three 50ms speech frames (>=150ms) represent real speech, not a key click.
      streaming.sendAudio(LOUD_FRAME);
      streaming.sendAudio(LOUD_FRAME);
      streaming.sendAudio(LOUD_FRAME);

      assert.deepEqual(await streaming.disconnect(), { text: "first part delayed tail" });
    },
    (socket, message) => {
      if (message.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      const audio = message.realtimeInput?.audio;
      if (audio && Buffer.from(audio.data, "base64")[0] === 1) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "first part" } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (message.realtimeInput?.audioStreamEnd) {
        setTimeout(() => {
          socket.send(
            JSON.stringify({ serverContent: { inputTranscription: { text: "delayed tail" } } })
          );
          socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
        }, 560);
      }
    }
  );
});

test("warm socket age guard expires at MAX_WARM_SOCKET_AGE_MS and rotates cleanly on pause", async () => {
  let clock = 1_000_000;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  server.on("connection", (socket) => {
    const conn = ++connections;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      const isLoud =
        msg.realtimeInput?.audio &&
        Buffer.from(msg.realtimeInput.audio.data, "base64")[0] === LOUD_FRAME[0];
      if (isLoud && conn === 1) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "Segment one." } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (isLoud && conn === 2) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "Segment two." } } })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    });
  });

  const streaming = new GeminiLiveStreaming({ now: () => clock });
  streaming.buildWebSocketUrl = ({ token }) =>
    `ws://127.0.0.1:${server.address().port}/?t=${token}`;

  try {
    await streaming.connect({
      token: "tok-1",
      mode: "openwhispr",
      refreshToken: async () => "tok-2",
    });
    assert.equal(streaming.isWarmReusable(), true);
    clock += MAX_WARM_SOCKET_AGE_MS;
    assert.equal(streaming.isWarmReusable(), false);

    // Send first utterance, let turn complete, then cross SESSION_ROTATE_AGE_MS on silence.
    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(streaming._turnEnded, true);

    clock = 1_000_000 + SESSION_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(FRAME), false, "triggers rotation on quiet pause");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(connections, 2);
    assert.equal(streaming.isConnected, true);

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(await streaming.disconnect(), { text: "Segment one. Segment two." });
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

const setupComplete = JSON.stringify({ setupComplete: {} });
const finalText = (text) => JSON.stringify({ serverContent: { inputTranscription: { text } } });
const partialText = (text) =>
  JSON.stringify({ serverContent: { interimInputTranscription: { text } } });
const turnComplete = JSON.stringify({ serverContent: { generationComplete: true } });
const isLoudAudio = (message) =>
  Boolean(message.realtimeInput?.audio) &&
  Buffer.from(message.realtimeInput.audio.data, "base64")[0] === LOUD_FRAME[0];

// Loopback Live server that tells its connections apart: `script(socket,
// message, conn)` reacts to each client message, `conn` counting from 1, and
// `received[conn - 1]` holds what that connection got.
async function withConnections(run, script, { now, serverOptions } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, ...serverOptions });
  await new Promise((resolve) => server.once("listening", resolve));
  const received = [];
  const urls = [];
  const sockets = [];
  server.on("connection", (socket, request) => {
    const conn = urls.push(request.url);
    sockets.push(socket);
    received.push([]);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      received[conn - 1].push(message);
      script(socket, message, conn);
    });
  });
  const port = server.address().port;
  const streaming = new GeminiLiveStreaming(now ? { now } : {});
  streaming.buildWebSocketUrl = ({ token }) => `ws://127.0.0.1:${port}/?t=${token}`;
  try {
    await run({ streaming, received, urls, sockets, port });
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
}

const answerSetup = (socket, message) => {
  if (message.setup) socket.send(setupComplete);
};

test("a direct warm socket is reused only while Google's inactivity timeout leaves room for the start (#3850)", async () => {
  assert.ok(DIRECT_WARM_SOCKET_IDLE_MS < LIVE_CLIENT_INACTIVITY_TIMEOUT_MS);
  let clock = 7_000_000;
  await withConnections(
    async ({ streaming }) => {
      await streaming.connect({ token: "key", mode: "byok" });
      assert.equal(streaming.isWarmReusable(), true);
      assert.equal(streaming.warmReuseRemainingMs(), DIRECT_WARM_SOCKET_IDLE_MS);

      clock += DIRECT_WARM_SOCKET_IDLE_MS - 1;
      assert.equal(streaming.isWarmReusable(), true);
      // Keep-alive pings were the only traffic since setup, and Google doesn't
      // count them, so the socket is closed for inactivity 30 s from now.
      clock += 1;
      assert.equal(streaming.isWarmReusable(), false);
      assert.equal(streaming.warmReuseRemainingMs(), 0);

      streaming.cleanup();
      assert.equal(streaming.warmReuseRemainingMs(), null);
    },
    answerSetup,
    { now: () => clock }
  );
});

test("a direct goAway retires a warm socket at once, even without a timeLeft", async () => {
  let clock = 7_500_000;
  await withConnections(
    async ({ streaming, sockets }) => {
      await streaming.connect({ token: "key", mode: "byok" });
      sockets[0].send(JSON.stringify({ goAway: {} }));
      await waitFor(() => streaming._goAwayDeadline !== null);
      assert.equal(streaming._goAwayDeadline, clock, "no timeLeft reads as no time left");
      assert.equal(streaming.isWarmReusable(), false);
      assert.equal(streaming.warmReuseRemainingMs(), 0);
    },
    answerSetup,
    { now: () => clock }
  );
});

test("the regional gateway keeps its 3-minute warm age and ignores goAway", async () => {
  let clock = 7_700_000;
  await withConnections(
    async ({ streaming, sockets, port }) => {
      await streaming.connect({
        mode: "openwhispr",
        token: "gw_token_warm_123456",
        websocketUrl: `ws://127.0.0.1:${port}/v1/gemini/live`,
        refreshToken: async () => "gw_token_warm_2_123456",
      });
      clock += DIRECT_WARM_SOCKET_IDLE_MS + 1000;
      assert.equal(streaming.isWarmReusable(), true);

      sockets[0].send(JSON.stringify({ goAway: { timeLeft: "1s" } }));
      await sleep(30);
      assert.equal(streaming._goAwayDeadline, null);
      assert.equal(streaming.isWarmReusable(), true);

      clock = 7_700_000 + MAX_WARM_SOCKET_AGE_MS;
      assert.equal(streaming.isWarmReusable(), false);
    },
    answerSetup,
    {
      now: () => clock,
      serverOptions: {
        handleProtocols: (protocols) =>
          protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
      },
    }
  );
});

test("a goAway rotates a direct dictation at its next pause and keeps the text", async () => {
  let clock = 8_000_000;
  await withConnections(
    async ({ streaming, sockets, urls }) => {
      const errors = [];
      streaming.onError = (error) => errors.push(error.message);
      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => streaming._turnEnded);

      sockets[0].send(JSON.stringify({ goAway: { timeLeft: "50s" } }));
      await waitFor(() => streaming._goAwayDeadline !== null);
      assert.equal(streaming._goAwayDeadline, clock + 50_000);

      // A quiet frame after the completed turn is the pause to rotate on.
      assert.equal(streaming.sendAudio(FRAME), false);
      await waitFor(() => urls.length === 2 && streaming.isConnected);
      assert.equal(streaming._goAwayDeadline, null, "the new session has no goAway");

      streaming.sendAudio(LOUD_FRAME);
      assert.deepEqual(await streaming.disconnect(), {
        text: "Before the goAway. After the goAway.",
      });
      assert.deepEqual(errors, []);
    },
    (socket, message, conn) => {
      if (message.setup) return socket.send(setupComplete);
      if (!isLoudAudio(message)) return;
      socket.send(finalText(conn === 1 ? "Before the goAway." : "After the goAway."));
      socket.send(turnComplete);
    },
    { now: () => clock }
  );
});

test("a goAway with no pause force-rotates just before its timeLeft runs out", async () => {
  let clock = 9_000_000;
  const firstStreamEnds = [];
  let secondAnswered = false;
  await withConnections(
    async ({ streaming, sockets, urls }) => {
      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => streaming.openTurnPartial !== "");

      sockets[0].send(JSON.stringify({ goAway: { timeLeft: "20s" } }));
      await waitFor(() => streaming._goAwayDeadline !== null);

      clock += 20_000 - GO_AWAY_FORCE_ROTATE_LEAD_MS - 1;
      assert.equal(streaming.sendAudio(LOUD_FRAME), true, "still speaking, still time left");
      assert.equal(urls.length, 1);

      clock += 1;
      assert.equal(streaming.sendAudio(LOUD_FRAME), false);
      await waitFor(() => urls.length === 2 && streaming.isConnected);
      // The old turn was finalized on its own session (no gateway-only skipCleanup).
      assert.deepEqual(firstStreamEnds, [{ audioStreamEnd: true }]);

      await waitFor(() => streaming.completedSegments.length === 2);
      assert.deepEqual(await streaming.disconnect(), {
        text: "Speaking through the goAway. Then on the new session.",
      });
    },
    (socket, message, conn) => {
      if (message.setup) return socket.send(setupComplete);
      if (conn === 1 && isLoudAudio(message)) {
        socket.send(partialText("Speaking through the goAway"));
      }
      if (conn === 1 && message.realtimeInput?.audioStreamEnd) {
        firstStreamEnds.push(message.realtimeInput);
        socket.send(finalText("Speaking through the goAway."));
        socket.send(turnComplete);
      }
      if (conn === 2 && isLoudAudio(message) && !secondAnswered) {
        secondAnswered = true;
        socket.send(finalText("Then on the new session."));
        socket.send(turnComplete);
      }
    },
    { now: () => clock }
  );
});

test("a direct meeting socket's goAway asks for the overlapping reconnect", async () => {
  await withConnections(async ({ streaming, sockets }) => {
    const expired = [];
    streaming.onSessionExpired = (info) => expired.push(info);
    await streaming.connect({ token: "key", mode: "byok", meetingMode: true, sampleRate: 24000 });
    sockets[0].send(JSON.stringify({ goAway: { timeLeft: "30s" } }));
    await waitFor(() => expired.length === 1);
    assert.deepEqual(expired, [{ proactive: true }]);
  }, answerSetup);
});

test("a BYOK dictation whose socket drops mid-recording reconnects and keeps its text (#3850)", async () => {
  let releaseSecondSetup;
  const secondSetup = new Promise((resolve) => (releaseSecondSetup = resolve));
  let secondAnswered = false;
  await withConnections(
    async ({ streaming, received, urls }) => {
      const errors = [];
      const sessionEnds = [];
      streaming.onError = (error) => errors.push(error.message);
      streaming.onSessionEnd = (data) => sessionEnds.push(data);

      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => streaming.isRotating);
      assert.equal(streaming.isConnected, false);

      // Four seconds of speech while the new session sets up: more than the
      // three-second cold-start cap, all of it held for the new session.
      const heldFrames = 80;
      for (let i = 0; i < heldFrames; i++) {
        assert.equal(streaming.sendAudio(LOUD_FRAME), false);
      }
      assert.ok(heldFrames * LOUD_FRAME.length <= ROTATION_BUFFER_SECONDS * 16000 * 2);
      releaseSecondSetup();

      await waitFor(() => streaming.isConnected && !streaming.isRotating);
      assert.equal(urls[1], urls[0], "the same key opens the new session");
      await waitFor(() => streaming.completedSegments.length === 3);
      await waitFor(() => audioFrames(received[1]).length >= heldFrames);
      assert.equal(audioFrames(received[1]).length, heldFrames);
      assert.deepEqual(await streaming.disconnect(), {
        text: "First turn. Still talking when it dropped After the drop.",
      });
      assert.deepEqual(errors, []);
      assert.deepEqual(sessionEnds, []);
    },
    (socket, message, conn) => {
      if (message.setup) {
        if (conn === 1) socket.send(setupComplete);
        else secondSetup.then(() => socket.send(setupComplete));
        return;
      }
      if (!isLoudAudio(message)) return;
      if (conn === 1) {
        socket.send(finalText("First turn."));
        socket.send(partialText("Still talking when it dropped"));
        setTimeout(() => socket.close(1008, "Session closed due to client inactivity."), 10);
      } else if (!secondAnswered) {
        secondAnswered = true;
        socket.send(finalText("After the drop."));
        socket.send(turnComplete);
      }
    }
  );
});

test("reconnects are capped per recording; the last drop hands the text over once", async () => {
  await withConnections(
    async ({ streaming, urls }) => {
      const errors = [];
      const sessionEnds = [];
      streaming.onError = (error) => errors.push(error.message);
      streaming.onSessionEnd = (data) => sessionEnds.push(data);

      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      for (let attempt = 1; attempt <= MAX_DROPPED_SESSION_RECOVERIES; attempt++) {
        await waitFor(() => urls.length === attempt + 1 && streaming.isConnected);
        streaming.sendAudio(LOUD_FRAME);
      }
      await waitFor(() => errors.length === 1);
      await sleep(30);

      const expected = "Turn 1. Turn 2. Turn 3. Turn 4.";
      assert.equal(urls.length, MAX_DROPPED_SESSION_RECOVERIES + 1);
      assert.deepEqual(errors, ["Connection lost (code: 1011)"]);
      assert.deepEqual(sessionEnds, [{ text: expected }]);
      assert.deepEqual(await streaming.disconnect(), { text: expected });

      // ipcHandlers keeps one client for every dictation, so the next
      // recording on it gets its own reconnects.
      const firstRecordingSessions = urls.length;
      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => urls.length === firstRecordingSessions + 2 && streaming.isConnected);
      assert.deepEqual(errors, ["Connection lost (code: 1011)"]);
      assert.equal(sessionEnds.length, 1);
      assert.deepEqual(await streaming.disconnect(), { text: "Turn 5." });
    },
    (socket, message, conn) => {
      if (message.setup) return socket.send(setupComplete);
      if (message.realtimeInput?.audioStreamEnd) return socket.send(turnComplete);
      if (!isLoudAudio(message) || socket.answered) return;
      socket.answered = true;
      socket.send(finalText(`Turn ${conn}.`));
      setTimeout(() => socket.close(1011, "Internal error encountered."), 10);
    }
  );
});

test("a reconnect the server refuses ends the dictation with the refusal and keeps the text", async () => {
  await withConnections(
    async ({ streaming, urls }) => {
      const errors = [];
      const sessionEnds = [];
      streaming.onError = (error) => errors.push(error.message);
      streaming.onSessionEnd = (data) => sessionEnds.push(data);

      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => errors.length === 1);

      assert.equal(urls.length, 2);
      assert.deepEqual(errors, ["Invalid Gemini API key. Check your key in Settings."]);
      assert.deepEqual(sessionEnds, [{ text: "Kept." }]);
      assert.equal(streaming.isRotating, false);
      assert.deepEqual(await streaming.disconnect(), { text: "Kept." });
    },
    (socket, message, conn) => {
      if (message.setup) {
        if (conn === 1) socket.send(setupComplete);
        else socket.close(1008, "API key not valid. Please pass a valid API key.");
        return;
      }
      if (conn === 1 && isLoudAudio(message)) {
        socket.send(finalText("Kept."));
        setTimeout(() => socket.close(1011, "Internal error encountered."), 10);
      }
    }
  );
});

test("an idle warm socket and a stop under way report the drop instead of reconnecting", async () => {
  // A warm socket with no audio yet has nothing to keep.
  await withConnections(async ({ streaming, sockets, urls }) => {
    const errors = [];
    streaming.onError = (error) => errors.push(error.message);
    await streaming.connect({ token: "key", mode: "byok" });
    sockets[0].close(1008, "Session closed due to client inactivity.");
    await waitFor(() => errors.length === 1);
    await sleep(30);
    assert.deepEqual(errors, ["Connection lost (code: 1008)"]);
    assert.equal(urls.length, 1);
  }, answerSetup);

  // Once audioStreamEnd is sent the stop owns the session; it ends with the text.
  await withConnections(
    async ({ streaming, urls }) => {
      const sessionEnds = [];
      streaming.onError = () => {};
      streaming.onSessionEnd = (data) => sessionEnds.push(data);
      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => streaming.openTurnPartial !== "");
      streaming.finalize();
      await waitFor(() => sessionEnds.length === 1);
      await sleep(30);
      assert.equal(urls.length, 1);
      assert.deepEqual(sessionEnds, [{ text: "Cut off at the stop" }]);
      assert.deepEqual(await streaming.disconnect(), { text: "Cut off at the stop" });
    },
    (socket, message) => {
      if (message.setup) return socket.send(setupComplete);
      if (isLoudAudio(message)) socket.send(partialText("Cut off at the stop"));
      if (message.realtimeInput?.audioStreamEnd) socket.close(1011, "Internal error encountered.");
    }
  );

  // A stop that took its text while the server's close was still in flight
  // (socket CLOSING, so no audioStreamEnd went out) owns the session too: the
  // close must not open a session the stop would then wait on.
  await withConnections(
    async ({ streaming, sockets, urls }) => {
      streaming.onError = () => {};
      await streaming.connect({ token: "key", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await waitFor(() => streaming.completedSegments.length === 1);

      // The server sends its close frame but holds the TCP teardown.
      sockets[0]._socket.pause();
      try {
        sockets[0].close(1011, "Internal error encountered.");
        await waitFor(() => streaming.ws?.readyState === WebSocket.CLOSING);
        const snapshot = await streaming.finalizeAndWait();
        assert.equal(snapshot.text, "Taken at the stop.");
        assert.equal(streaming._audioStreamEndSentAt, null);
      } finally {
        sockets[0]._socket.resume();
      }
      await waitFor(() => !streaming.ws);
      await sleep(30);
      assert.equal(urls.length, 1);
      const stopStartedAt = Date.now();
      assert.deepEqual(await streaming.disconnect(), { text: "Taken at the stop." });
      assert.ok(Date.now() - stopStartedAt < 500, "the stop answers from its snapshot");
    },
    (socket, message) => {
      if (message.setup) return socket.send(setupComplete);
      if (isLoudAudio(message)) socket.send(finalText("Taken at the stop."));
    }
  );
});

test("regional gateway validates URL allowlist, sends auth subprotocol, and awaits inline cleanup", async () => {
  assert.equal(
    isAllowedGeminiGatewayUrl(
      "wss://openwhispr-gemini-stt-us-1038843736224.us-east4.run.app/v1/gemini/live"
    ),
    true
  );
  assert.equal(isAllowedGeminiGatewayUrl("wss://orukeet.gizmovoice.ai/v1/gemini/live"), true);
  assert.equal(isAllowedGeminiGatewayUrl("http://evil.example.com/ws"), false);
  assert.equal(isAllowedGeminiGatewayUrl("wss://evil.example.com/ws"), false);
  assert.equal(
    isAllowedGeminiGatewayUrl(
      "wss://openwhispr-gemini-stt-us-123.run.app/v1/gemini/live?leak=secret"
    ),
    false
  );

  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  let seenProtocols = "";
  server.on("connection", (socket, req) => {
    seenProtocols = req.headers["sec-websocket-protocol"] || "";
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (msg.realtimeInput?.audioStreamEnd) {
        socket.send(
          JSON.stringify({ serverContent: { inputTranscription: { text: "um hello world" } } })
        );
        socket.send(
          JSON.stringify({
            serverContent: {
              generationComplete: true,
              asrMetadata: { backend: "azure-mai-streaming", model: "MAI-Transcribe-2-Streaming" },
            },
          })
        );
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              serverContent: {
                cleanup: {
                  status: "complete",
                  text: "Hello, world.",
                  model: "gemma-4-31b",
                  processingMs: 185,
                  inputTokens: 42,
                  outputTokens: 4,
                  receipt: "eyJ2IjoxfQ.sig",
                },
              },
            })
          );
        }, 40);
      }
    });
  });

  const gatewayUrl = `ws://127.0.0.1:${server.address().port}/v1/gemini/live`;
  const streaming = new GeminiLiveStreaming();
  try {
    await streaming.connect({
      mode: "openwhispr",
      token: "gw_signed_session_token_123456",
      websocketUrl: gatewayUrl,
      expectCleanup: true,
    });
    assert.match(seenProtocols, /openwhispr\.gemini\.v1/);
    assert.match(seenProtocols, /auth\.gw_signed_session_token_123456/);
    streaming.sendAudio(LOUD_FRAME);
    const finalized = await streaming.finalizeAndWait();
    assert.equal(finalized.text, "um hello world");
    assert.equal(typeof finalized.asrFinalMs, "number");
    assert.equal(finalized.cleanup?.status, "complete");
    assert.equal(finalized.cleanup?.text, "Hello, world.");
    assert.equal(finalized.cleanup?.model, "gemma-4-31b");
    assert.equal(streaming.currentModel, "MAI-Transcribe-2-Streaming");
    assert.deepEqual(await streaming.disconnect(), { text: "um hello world" });
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("gateway inline cleanup resolves turn wait immediately when >=3 noise frames reopened a settled turn", async () => {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    let sentInitialTurn = false;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (msg.realtimeInput?.audio && !sentInitialTurn) {
        sentInitialTurn = true;
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "settled before noise" } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
        return;
      }
      if (msg.realtimeInput?.audioStreamEnd) {
        // Gateway TURN_SETTLE_TIMEOUT_MS dispatches cleanup directly without a second generationComplete.
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              serverContent: {
                cleanup: {
                  status: "complete",
                  text: "Settled before noise.",
                  model: "gemma-4-31b",
                  processingMs: 35,
                },
              },
            })
          );
        }, 60);
      }
    });
  });

  const gatewayUrl = `ws://127.0.0.1:${server.address().port}/v1/gemini/live`;
  const streaming = new GeminiLiveStreaming();
  try {
    await streaming.connect({
      mode: "openwhispr",
      token: "gw_signed_session_token_reopen",
      websocketUrl: gatewayUrl,
      expectCleanup: true,
    });
    streaming.sendAudio(Buffer.alloc(1600, 1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(streaming._turnEnded, true);

    // >=3 loud frames of trailing room noise clear _reopenedWithoutPartial without new speech.
    streaming.sendAudio(LOUD_FRAME);
    streaming.sendAudio(LOUD_FRAME);
    streaming.sendAudio(LOUD_FRAME);
    assert.equal(streaming._turnEnded, false);
    assert.equal(streaming._reopenedWithoutPartial, false);

    const start = Date.now();
    const finalized = await streaming.finalizeAndWait();
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 500, `expected cleanup to end turn wait (<500ms), got ${elapsed}ms`);
    assert.equal(finalized.text, "settled before noise");
    assert.equal(finalized.cleanup?.status, "complete");
    assert.equal(finalized.cleanup?.text, "Settled before noise.");
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("rotated gateway session disables inline cleanup so partial post-rotation cleanup never overwrites full transcript", async () => {
  let clock = 2_000_000;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  let conn2Replied = false;
  const conn1StreamEnds = [];
  server.on("connection", (socket) => {
    const conn = ++connections;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (conn === 1 && msg.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "First nine minutes of ideas." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (conn === 1 && msg.realtimeInput?.audioStreamEnd) {
        conn1StreamEnds.push(msg.realtimeInput);
      }
      if (conn === 2 && msg.realtimeInput?.audio && !conn2Replied) {
        conn2Replied = true;
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "Final two minutes." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (conn === 2 && msg.realtimeInput?.audioStreamEnd) {
        // Even if an older gateway still sends inline cleanup for conn 2's partial slice,
        // the desktop client must discard it and hand the full stitched transcript to /api/reason.
        socket.send(
          JSON.stringify({
            serverContent: {
              cleanup: {
                status: "complete",
                text: "Final two minutes.",
                model: "gemma-4-31b",
                processingMs: 50,
              },
            },
          })
        );
      }
    });
  });

  const gatewayUrl = `ws://127.0.0.1:${server.address().port}/v1/gemini/live`;
  const streaming = new GeminiLiveStreaming({ now: () => clock });
  const refreshCalls = [];

  try {
    await streaming.connect({
      mode: "openwhispr",
      token: "gw_token_initial_123456",
      websocketUrl: gatewayUrl,
      expectCleanup: true,
      refreshToken: async (opts) => {
        refreshCalls.push(opts);
        return {
          token: "gw_token_rotated_123456",
          websocketUrl: gatewayUrl,
          cleanup: true,
        };
      },
    });

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(streaming._turnEnded, true);

    clock += SESSION_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(FRAME), false);
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(connections, 2);
    assert.deepEqual(refreshCalls, [{ rotated: true }]);
    assert.equal(
      conn1StreamEnds.length,
      0,
      "settled outgoing socket rotates without sending audioStreamEnd"
    );
    assert.equal(streaming._expectGatewayCleanup, false);

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const finalized = await streaming.finalizeAndWait();
    assert.equal(finalized.text, "First nine minutes of ideas. Final two minutes.");
    assert.equal(finalized.cleanup, null);
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("continuous speech force-rotates at SESSION_FORCE_ROTATE_AGE_MS with skipCleanup", async () => {
  let clock = 3_000_000;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  let conn2Replied = false;
  const conn1StreamEnds = [];
  server.on("connection", (socket) => {
    const conn = ++connections;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (conn === 1 && msg.realtimeInput?.audio) {
        // Non-stop speech: only interim partial, never generationComplete until forced end.
        socket.send(
          JSON.stringify({
            serverContent: { interimInputTranscription: { text: "Talking nonstop without pause" } },
          })
        );
      }
      if (conn === 1 && msg.realtimeInput?.audioStreamEnd) {
        conn1StreamEnds.push(msg.realtimeInput);
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "Talking nonstop without pause." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (conn === 2 && msg.realtimeInput?.audio && !conn2Replied) {
        conn2Replied = true;
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "Still going after rotation." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    });
  });

  const gatewayUrl = `ws://127.0.0.1:${server.address().port}/v1/gemini/live`;
  const streaming = new GeminiLiveStreaming({ now: () => clock });
  try {
    await streaming.connect({
      mode: "openwhispr",
      token: "gw_token_nonstop_123456",
      websocketUrl: gatewayUrl,
      expectCleanup: true,
      refreshToken: async () => ({
        token: "gw_token_nonstop_2_123456",
        websocketUrl: gatewayUrl,
        cleanup: false,
      }),
    });

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(streaming._turnEnded, false);

    // At 8.5 min with active speech, do NOT rotate mid-utterance yet.
    clock += SESSION_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), true);
    assert.equal(connections, 1);

    // At 9.5 min, force-rotate even without a quiet pause so 10-min hard cap doesn't cut speech.
    clock = 3_000_000 + SESSION_FORCE_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), false);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(connections, 2);
    assert.deepEqual(conn1StreamEnds, [{ audioStreamEnd: true, skipCleanup: true }]);

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const finalized = await streaming.finalizeAndWait();
    assert.equal(finalized.text, "Talking nonstop without pause. Still going after rotation.");
    assert.equal(finalized.cleanup, null);
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("in-flight rotation awaits token refresh on stop, preserves buffered audio, omits skipCleanup on BYOK, and aborts cleanly on cancel", async () => {
  let clock = 4_000_000;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  const byokStreamEnds = [];
  server.on("connection", (socket) => {
    const conn = ++connections;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (conn === 1 && msg.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({
            serverContent: { interimInputTranscription: { text: "BYOK nonstop" } },
          })
        );
      }
      if (conn === 1 && msg.realtimeInput?.audioStreamEnd) {
        byokStreamEnds.push(msg.realtimeInput);
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "BYOK nonstop." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (conn === 2 && msg.realtimeInput?.audio) {
        socket.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: "Buffered during rotation." } },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    });
  });

  const streaming = new GeminiLiveStreaming({ now: () => clock });
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}/ws`;

  try {
    await streaming.connect({ mode: "byok", token: "byok-key" });
    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 25));

    clock += SESSION_FORCE_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), false);
    // Stop immediately while _rotateBeforeSessionCap is still in flight!
    const stopped = await streaming.disconnect({ commit: true });
    assert.equal(connections, 2);
    assert.deepEqual(
      byokStreamEnds,
      [{ audioStreamEnd: true }],
      "BYOK direct socket must never receive gateway-only skipCleanup field"
    );
    assert.equal(stopped.text, "BYOK nonstop. Buffered during rotation.");

    // Also verify cancel (commit: false) during a slow refreshToken never opens a rogue socket.
    let cancelClock = 5_000_000;
    const cancelStream = new GeminiLiveStreaming({ now: () => cancelClock });
    cancelStream.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}/ws`;
    await cancelStream.connect({
      mode: "openwhispr",
      token: "m1",
      refreshToken: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return "m2";
      },
    });
    cancelStream._turnEnded = true;
    cancelClock += SESSION_ROTATE_AGE_MS + 1000;
    const beforeCancelConns = connections;
    assert.equal(cancelStream.sendAudio(FRAME), false);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await cancelStream.disconnect({ commit: false });
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(connections, beforeCancelConns, "cancelled rotation must not open a new socket");
    assert.equal(cancelStream.isConnected, false);
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

function makeSinePcm16(sampleRate, freqHz, durationMs, amplitude = 16000) {
  const sampleCount = Math.round((sampleRate * durationMs) / 1000);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return Buffer.from(samples.buffer);
}

test("PcmResampler 24k->16k passes speech frequencies and attenuates aliasing frequencies", () => {
  const resampleAll = (pcm24k, chunkBytes = pcm24k.length) => {
    const resampler = new PcmResampler({ inputRate: 24000, outputRate: 16000 });
    const chunks = [];
    for (let offset = 0; offset < pcm24k.length; offset += chunkBytes) {
      chunks.push(resampler.process(pcm24k.subarray(offset, offset + chunkBytes)));
    }
    chunks.push(resampler.flush());
    return Buffer.concat(chunks);
  };

  const speech24k = makeSinePcm16(24000, 1000, 100);
  const speech16k = resampleAll(speech24k, 1600);
  assert.equal(speech16k.length, (speech24k.length / 2) * (16000 / 24000) * 2);
  const speechGain =
    computePcm16Rms(speech16k.subarray(64, speech16k.length - 64)) / computePcm16Rms(speech24k);
  assert.ok(
    speechGain > 0.95 && speechGain < 1.05,
    `expected ~1.0 gain at 1kHz, got ${speechGain}`
  );

  // 10 kHz sits above 16 kHz's 8 kHz Nyquist and must be attenuated instead of folding to 6 kHz.
  const alias24k = makeSinePcm16(24000, 10000, 100);
  const alias16k = resampleAll(alias24k);
  const aliasGain =
    computePcm16Rms(alias16k.subarray(64, alias16k.length - 64)) / computePcm16Rms(alias24k);
  assert.ok(aliasGain < 0.02, `expected strong attenuation at 10kHz, got gain=${aliasGain}`);
});

test("meeting mode: downsamples 24k->16k, flushes tail on stop without double-emitting, strips restated suffixes, and keeps gateway open past 8.5 min", async () => {
  let clock = 10_000_000;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  const received = [];
  server.on("connection", (socket) => {
    connections++;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (msg.realtimeInput?.audio && received.filter((m) => m.realtimeInput?.audio).length === 1) {
        socket.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "First turn.", speechStartOffsetMs: 1250 },
            },
          })
        );
        socket.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "Second turn.", speechStartOffsetMs: 4500 },
            },
          })
        );
        socket.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: {
                text: "Third line one.\nThird line two.",
                speechStartOffsetMs: 7000,
              },
            },
          })
        );
        // Full-session restatement on turn 4 AND post-rotation suffix restatement both strip cleanly.
        socket.send(
          JSON.stringify({
            serverContent: {
              interimInputTranscription: {
                text: "First turn.Second turn.Third line one.\nThird line two.Fourth partial",
              },
            },
          })
        );
        socket.send(
          JSON.stringify({
            serverContent: {
              interimInputTranscription: {
                text: "Third line one.\nThird line two.Rotated partial",
              },
            },
          })
        );
        socket.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "Fourth turn.", speechStartOffsetMs: 9100 },
            },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
      if (msg.realtimeInput?.audioStreamEnd) {
        socket.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "Final flushed words.", speechStartOffsetMs: 12_000 },
            },
          })
        );
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    });
  });

  const gatewayUrl = `ws://127.0.0.1:${server.address().port}/v1/gemini/live`;
  const streaming = new GeminiLiveStreaming({ now: () => clock });
  const finals = [];
  const partials = [];
  let expiredCalls = 0;
  streaming.onFinalTranscript = (text, ts) => finals.push({ text, ts });
  streaming.onPartialTranscript = (text) => partials.push(text);
  streaming.onSessionExpired = () => expiredCalls++;

  try {
    await streaming.connect({
      mode: "openwhispr",
      token: "gw_meeting_session_token_123456",
      gatewayUrl,
      meetingMode: true,
      inputSampleRate: 24000,
      streamLabel: "mic",
      keyterms: ["OpenWhispr", "Priya Nair"],
      omitLanguage: true,
    });

    assert.deepEqual(received[0].setup.inputAudioTranscription, {
      mode: "VERBATIM",
      customVocabulary: ["OpenWhispr", "Priya Nair"],
    });

    // Even a tiny sub-lookahead first chunk (< 32 samples) anchors sessionStartedAt and increments caller audioBytesSent.
    const tinyFirst = Buffer.alloc(20, 1);
    assert.equal(sendMeetingStreamingAudio(streaming, tinyFirst, 500_000), true);
    assert.equal(streaming.sessionStartedAt, 500_000);
    assert.equal(streaming.audioBytesSent, 20);

    const pcm24k = makeSinePcm16(24000, 1000, 50); // 2400 bytes at 24 kHz
    assert.equal(sendMeetingStreamingAudio(streaming, pcm24k, 500_020), true);
    assert.equal(
      streaming.sessionStartedAt,
      500_000,
      "second chunk must not overwrite sessionStartedAt"
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepEqual(finals, [
      { text: "First turn.", ts: 501_250 },
      { text: "Second turn.", ts: 504_500 },
      { text: "Third line one.\nThird line two.", ts: 507_000 },
      { text: "Fourth turn.", ts: 509_100 },
    ]);
    assert.deepEqual(partials, ["Fourth partial", "Rotated partial"]);

    // Gateway session disables client-side rotation and 8.5-min proactive expiry,
    // then proactively requests Cloud Run socket renewal at 55 minutes (before 60-min LB cap).
    clock += SESSION_ROTATE_AGE_MS + 60_000;
    const tailSpeech = makeSinePcm16(24000, 900, 50, 12000);
    assert.equal(sendMeetingStreamingAudio(streaming, tailSpeech, 500_000 + 600_000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 1, "gateway session must not self-rotate client-side");
    assert.equal(expiredCalls, 0, "gateway session must not fire onSessionExpired at 8.5 min");

    clock += GATEWAY_MEETING_PREEMPT_MS;
    const preEmptSilence = Buffer.alloc(0);
    assert.equal(sendMeetingStreamingAudio(streaming, preEmptSilence, 500_000 + 3_400_000), true);
    assert.equal(expiredCalls, 0, "zero-byte flush alone does not fire pre-empt");
    const tinyCheck = Buffer.alloc(2, 0);
    assert.equal(sendMeetingStreamingAudio(streaming, tinyCheck, 500_000 + 3_400_050), true);
    assert.equal(expiredCalls, 1, "gateway session fires proactive onSessionExpired at 55 min");

    // Stop flushes PcmResampler lookahead so total wire samples equal exact 2/3 of 24 kHz input,
    // awaits the final turn, and never double-emits the final segment.
    await streaming.disconnect({ commit: true });
    const totalInputSamples =
      (tinyFirst.length + pcm24k.length + tailSpeech.length + tinyCheck.length) / 2;
    const totalWireBytes = audioFrames(received).reduce(
      (sum, f) => sum + Buffer.from(f.realtimeInput.audio.data, "base64").length,
      0
    );
    assert.equal(totalWireBytes, Math.ceil((totalInputSamples * 2) / 3) * 2);
    assert.equal(finals.length, 5);
    assert.deepEqual(finals[4], { text: "Final flushed words.", ts: 512_000 });

    // Memory bound check: completedSegments never grows past MAX_MEETING_COMPLETED_SEGMENTS.
    const capCheck = new GeminiLiveStreaming();
    capCheck.meetingMode = true;
    for (let i = 0; i < MAX_MEETING_COMPLETED_SEGMENTS + 15; i++) {
      capCheck.handleMessage(
        Buffer.from(JSON.stringify({ serverContent: { inputTranscription: { text: `Seg ${i}` } } }))
      );
    }
    assert.equal(capCheck.completedSegments.length, MAX_MEETING_COMPLETED_SEGMENTS);
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("meeting mode direct BYOK: speech-onset timestamps on quiet system audio, proactive expiry, and 24k takeUnsentAudio replay without double-resampling", async () => {
  let clock = 2_000_000;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  let connections = 0;
  const wireFrames = [];
  server.on("connection", (socket) => {
    connections++;
    let audioCount = 0;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (msg.realtimeInput?.audio) {
        wireFrames.push(Buffer.from(msg.realtimeInput.audio.data, "base64"));
        audioCount++;
        if (audioCount === 1) {
          setTimeout(() => {
            socket.send(
              JSON.stringify({
                serverContent: { inputTranscription: { text: "Direct spoken turn." } },
              })
            );
            socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
          }, 20);
        }
      }
    });
  });

  const aborted = new GeminiLiveStreaming({ now: () => clock });
  aborted.beginConnecting({ inputSampleRate: 24000 });
  const chunk24k = makeSinePcm16(24000, 600, 100, 200); // 4800 bytes at 24 kHz, quiet system speech (~0.004 RMS)
  for (let i = 0; i < 35; i++) aborted.sendAudio(chunk24k, { capturedAt: 1000 + i * 100 });
  assert.equal(aborted.coldStartBufferSize, 3 * 24000 * 2);
  const unsent = aborted.takeUnsentAudio();
  assert.equal(unsent.length, 30);
  assert.equal(
    unsent[0].buffer.length,
    4800,
    "cold-start buffer stores raw 24 kHz pre-resampled PCM"
  );
  assert.equal(unsent[0].capturedAt, 1000);
  assert.deepEqual(aborted.takeUnsentAudio(), []);

  const streaming = new GeminiLiveStreaming({ now: () => clock });
  streaming.buildWebSocketUrl = ({ token }) =>
    `ws://127.0.0.1:${server.address().port}/?key=${token}`;
  const finals = [];
  const expired = [];
  streaming.onFinalTranscript = (text, ts) => finals.push({ text, ts });
  streaming.onSessionExpired = (info) => expired.push(info);

  try {
    await streaming.connect({
      mode: "byok",
      token: "AI-BYOK-KEY",
      meetingMode: true,
      streamLabel: "system",
      inputSampleRate: 24000,
    });

    // Replay the first unsent 24 kHz chunk into the replacement session: must resample 24k->16k ONCE (3200 bytes total after flush),
    // and quiet system-loopback audio (~0.004 RMS < 0.012 mic threshold) still stamps _turnSpeechStartAt!
    assert.equal(
      sendMeetingStreamingAudio(streaming, unsent[0].buffer, unsent[0].capturedAt),
      true
    );
    clock = 2_005_000;
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepEqual(finals, [{ text: "Direct spoken turn.", ts: 1000 }]);

    clock = 2_000_000 + SESSION_ROTATE_AGE_MS + 1000;
    assert.equal(sendMeetingStreamingAudio(streaming, Buffer.alloc(2400), clock), true);
    assert.equal(sendMeetingStreamingAudio(streaming, Buffer.alloc(2400), clock + 50), true);
    assert.deepEqual(expired, [{ proactive: true }]);
    assert.equal(connections, 1, "direct BYOK meeting must delegate reconnect to ipcHandlers");

    await streaming.disconnect({ commit: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const totalWireBytes = wireFrames.reduce((sum, b) => sum + b.length, 0);
    // 4800 + 2400 + 2400 = 9600 bytes at 24 kHz -> exact 6400 bytes at 16 kHz (never 4266 double-resampled bytes).
    assert.equal(totalWireBytes, 6400);
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("GeminiLiveStreaming anchors gateway speech offsets to captureClock.firstSampleAt rather than stale sessionStartedAt", () => {
  const streaming = new GeminiLiveStreaming({ now: () => 500_000 });
  const finals = [];
  streaming.meetingMode = true;
  streaming.inputSampleRate = 16000;
  streaming.onFinalTranscript = (text, startTs, endTs) => finals.push({ text, startTs, endTs });
  streaming.sessionStartedAt = 100_000; // earlier than captureClock.firstSampleAt
  streaming.captureClock = {
    firstSampleAt: 105_000,
    elapsedMs: (offsetMs) => offsetMs,
  };
  streaming.audioBytesSent = 16000 * 2 * 5; // 5000ms sent

  streaming.handleMessage(
    JSON.stringify({
      serverContent: {
        inputTranscription: {
          text: "Anchored turn.",
          speechStartOffsetMs: 1000,
          speechEndOffsetMs: 2500,
        },
      },
    })
  );

  assert.deepEqual(finals, [{ text: "Anchored turn.", startTs: 106_000, endTs: 107_500 }]);
});

test("C3: disconnect cancels in-flight connect pendingReject before cleanup on commit true/false", async () => {
  for (const commit of [true, false]) {
    const streaming = new GeminiLiveStreaming();
    let closed = false;
    streaming.ws = {
      readyState: 0, // CONNECTING
      close() {
        closed = true;
      },
    };
    streaming.isConnecting = true;
    const pending = new Promise((resolve, reject) => {
      streaming.pendingResolve = resolve;
      streaming.pendingReject = reject;
    });

    await streaming.disconnect({ commit });
    await assert.rejects(pending, /Realtime connection cancelled/);
    assert.equal(closed, true);
    assert.equal(streaming.pendingReject, null);
  }

  // Fast-path commit:false while a disconnect is already in flight also rejects pending connect.
  const streaming = new GeminiLiveStreaming();
  let releaseFinalize;
  streaming.ws = { readyState: 1, close() {} };
  streaming.finalizeAndWait = () =>
    new Promise((resolve) => {
      releaseFinalize = resolve;
    });
  const firstDisconnect = streaming.disconnect({ commit: true });
  const pending = new Promise((resolve, reject) => {
    streaming.pendingResolve = resolve;
    streaming.pendingReject = reject;
  });
  streaming.disconnect({ commit: false });
  await assert.rejects(pending, /Realtime connection cancelled/);
  releaseFinalize();
  await firstDisconnect;
});

test("H1: closeFrameError tags transient close frames with networkCode", () => {
  const transient1011 = closeFrameError(1011, "Upstream unavailable", { isGateway: true });
  assert.equal(transient1011.code, "TRANSIENT_CLOSE");
  assert.equal(transient1011.networkCode, "UPSTREAM_UNAVAILABLE");

  const auth1011 = closeFrameError(1011, "Token expired", { isGateway: true });
  assert.equal(auth1011.code, "AUTH_EXPIRED");
  assert.equal(auth1011.networkCode, undefined);

  const drop1006 = closeFrameError(1006, "", { isGateway: true });
  assert.equal(drop1006.networkCode, "ECONNRESET");

  const restart1012 = closeFrameError(1012, "Service restart", { isGateway: true });
  assert.equal(restart1012.networkCode, "UPSTREAM_UNAVAILABLE");
});

test("M1: _awaitTurnEnd skips 800ms meeting silence short-probe on gateway sessions", async () => {
  const gateway = new GeminiLiveStreaming();
  gateway.meetingMode = true;
  gateway._isGatewaySession = true;
  gateway._consecutiveSilentAudioMs = 1000;
  gateway._audioStreamEndSentAt = Date.now();
  gateway._reopenedWithoutPartial = false;

  setTimeout(() => {
    gateway._resolveTurnEnd();
  }, 950);
  const start = Date.now();
  await gateway._awaitTurnEnd();
  const settledAt = Date.now() - start;
  assert.ok(
    settledAt >= 880,
    `gateway session should wait past 800ms probe, settled in ${settledAt}ms`
  );

  // Non-gateway direct meeting session still takes the 800ms short-probe.
  const direct = new GeminiLiveStreaming();
  direct.meetingMode = true;
  direct._isGatewaySession = false;
  direct._consecutiveSilentAudioMs = 1000;
  direct._audioStreamEndSentAt = Date.now();
  const directStart = Date.now();
  await direct._awaitTurnEnd();
  const directElapsed = Date.now() - directStart;
  assert.ok(
    directElapsed < 1300,
    `direct meeting session should short-probe at ~800ms, took ${directElapsed}ms`
  );
});

test("M2: meeting mic uses 0.008 RMS reopen threshold while dictation uses 0.012", () => {
  // ~0.0095 RMS PCM16 frame: above meeting mic (0.008) but below dictation (0.012).
  const midFrame = makeSinePcm16(16000, 500, 50, 440);
  const rms = computePcm16Rms(midFrame);
  assert.ok(rms > 0.008 && rms < 0.012, `expected RMS between 0.008 and 0.012, got ${rms}`);

  const makeConnected = ({ meetingMode, streamLabel }) => {
    const s = new GeminiLiveStreaming();
    s.ws = { readyState: 1, send() {} };
    s.isConnected = true;
    s.meetingMode = meetingMode;
    s.streamLabel = streamLabel;
    s._turnEnded = true;
    return s;
  };

  const meetingMic = makeConnected({ meetingMode: true, streamLabel: "mic" });
  meetingMic.sendAudio(midFrame, 1000);
  assert.equal(meetingMic._turnEnded, false, "meeting mic should reopen at 0.0095 RMS");

  const dictation = makeConnected({ meetingMode: false, streamLabel: null });
  dictation.sendAudio(midFrame, 1000);
  assert.equal(dictation._turnEnded, true, "dictation should stay closed at 0.0095 RMS");
});

test("L12 & R1-M5: connect 1011 retry and rotation clear stale targetLanguage/omitLanguage/gateway fields and abort on disconnect", async () => {
  const retryClient = new GeminiLiveStreaming();
  const openCalls = [];
  retryClient._openSocket = async (opts) => {
    openCalls.push(opts);
    if (openCalls.length === 1) {
      throw Object.assign(new Error("transient"), {
        code: "TRANSIENT_CLOSE",
        networkCode: "UPSTREAM_UNAVAILABLE",
      });
    }
  };

  // Object refresh without targetLanguage/omitLanguage clears stale values from initial options.
  await retryClient.connect({
    mode: "openwhispr",
    token: "tok_1234567890123456",
    gatewayUrl: "wss://old.openwhispr.com/v1/gemini/live",
    resolvedModel: "gemini-3.5-transcribe-live",
    targetLanguage: "es",
    omitLanguage: true,
    refreshToken: async () => ({
      token: "tok_refreshed_123456",
      gatewayUrl: "wss://new.openwhispr.com/v1/gemini/live",
      model: "MAI-Transcribe-2-Streaming",
    }),
  });

  assert.equal(openCalls.length, 2);
  assert.equal(retryClient.currentModel, "MAI-Transcribe-2-Streaming");
  assert.equal(openCalls[1].gatewayUrl, "wss://new.openwhispr.com/v1/gemini/live");
  assert.equal(openCalls[1].websocketUrl, "wss://new.openwhispr.com/v1/gemini/live");
  assert.equal(openCalls[1].targetLanguage, undefined);
  assert.equal(openCalls[1].omitLanguage, undefined);

  // String-token fallback clears gatewayUrl, websocketUrl, resolvedModel, expectCleanup, targetLanguage, omitLanguage.
  const stringFallbackClient = new GeminiLiveStreaming();
  const stringOpenCalls = [];
  stringFallbackClient._openSocket = async (opts) => {
    stringOpenCalls.push(opts);
    if (stringOpenCalls.length === 1) {
      throw Object.assign(new Error("transient"), { code: "AUTH_EXPIRED" });
    }
  };
  await stringFallbackClient.connect({
    mode: "openwhispr",
    token: "tok_1234567890123456",
    gatewayUrl: "wss://old.openwhispr.com/v1/gemini/live",
    websocketUrl: "wss://old.openwhispr.com/v1/gemini/live",
    resolvedModel: "MAI-Transcribe-2-Streaming",
    expectCleanup: true,
    targetLanguage: "es",
    omitLanguage: true,
    refreshToken: async () => "auth_tokens/direct_ephemeral_token",
  });
  assert.equal(stringOpenCalls.length, 2);
  assert.equal(stringOpenCalls[1].token, "auth_tokens/direct_ephemeral_token");
  assert.equal(stringOpenCalls[1].gatewayUrl, undefined);
  assert.equal(stringOpenCalls[1].websocketUrl, undefined);
  assert.equal(stringOpenCalls[1].resolvedModel, undefined);
  assert.equal(stringOpenCalls[1].expectCleanup, false);
  assert.equal(stringOpenCalls[1].targetLanguage, undefined);
  assert.equal(stringOpenCalls[1].omitLanguage, undefined);
  assert.equal(stringFallbackClient._isGatewaySession, false);
  assert.equal(stringFallbackClient._expectGatewayCleanup, false);

  // Rotation applies explicit targetLanguage/omitLanguage and clears stale ones when omitted.
  const rotateClient = new GeminiLiveStreaming();
  const connectCalls = [];
  rotateClient.connect = async (opts) => {
    connectCalls.push(opts);
  };
  rotateClient._connectOptions = {
    mode: "openwhispr",
    token: "tok_old_123456789012",
    gatewayUrl: "wss://old.openwhispr.com/v1/gemini/live",
    websocketUrl: "wss://old.openwhispr.com/v1/gemini/live",
    targetLanguage: "de",
    omitLanguage: false,
    refreshToken: async () => ({
      token: "tok_rot_123456789012",
      gatewayUrl: "wss://rotated.openwhispr.com/v1/gemini/live",
      model: "MAI-Transcribe-2-Streaming",
      targetLanguage: "fr",
      omitLanguage: true,
    }),
  };
  await rotateClient._rotateBeforeSessionCap();
  assert.equal(connectCalls.length, 1);
  assert.equal(connectCalls[0].gatewayUrl, "wss://rotated.openwhispr.com/v1/gemini/live");
  assert.equal(connectCalls[0].websocketUrl, "wss://rotated.openwhispr.com/v1/gemini/live");
  assert.equal(connectCalls[0].resolvedModel, "MAI-Transcribe-2-Streaming");
  assert.equal(connectCalls[0].targetLanguage, "fr");
  assert.equal(connectCalls[0].omitLanguage, true);

  rotateClient._connectOptions = {
    ...rotateClient._connectOptions,
    targetLanguage: "fr",
    omitLanguage: true,
    refreshToken: async () => ({
      token: "tok_rot_2_1234567890",
      gatewayUrl: "wss://rotated2.openwhispr.com/v1/gemini/live",
      model: "MAI-Transcribe-2-Streaming",
    }),
  };
  await rotateClient._rotateBeforeSessionCap();
  assert.equal(connectCalls.length, 2);
  assert.equal(connectCalls[1].targetLanguage, undefined);
  assert.equal(connectCalls[1].omitLanguage, undefined);

  // Disconnect while refreshToken() is pending during 1011 retry aborts without opening an orphan socket.
  const cancelledClient = new GeminiLiveStreaming();
  let cancelledOpenCount = 0;
  let resolveRefresh;
  cancelledClient._openSocket = async () => {
    cancelledOpenCount += 1;
    if (cancelledOpenCount === 1) {
      throw Object.assign(new Error("transient"), { code: "TRANSIENT_CLOSE" });
    }
  };
  const pendingConnect = cancelledClient.connect({
    mode: "openwhispr",
    token: "tok_1234567890123456",
    refreshToken: () =>
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await cancelledClient.disconnect({ commit: false });
  resolveRefresh({ token: "tok_late_123456789012" });
  await assert.rejects(pendingConnect, /Realtime connection cancelled/);
  assert.equal(cancelledOpenCount, 1, "must not open a second socket after disconnect");
  assert.equal(cancelledClient.bufferingAudio, false);
});

const meetingTurn = (now) => {
  const streaming = new GeminiLiveStreaming({ now });
  streaming.meetingMode = true;
  streaming.sessionStartedAt = now();
  const finals = [];
  streaming.onFinalTranscript = (text, timestamp, endTimestamp, options) =>
    finals.push({ text, sentenceTimings: options?.sentenceTimings ?? null });
  const partial = (text) =>
    streaming.handleMessage(
      JSON.stringify({ serverContent: { interimInputTranscription: { text } } })
    );
  const final = (text) =>
    streaming.handleMessage(JSON.stringify({ serverContent: { inputTranscription: { text } } }));
  return { streaming, finals, partial, final };
};

test("meeting finals carry the time each sentence ended in the partials", () => {
  let clock = 100_000;
  const { streaming, finals, partial, final } = meetingTurn(() => clock);

  // Audio capture time (_turnSpeechEndAt) takes precedence over wall-clock decode time.
  clock = 101_500;
  streaming._turnSpeechEndAt = 101_000;
  partial("Hello there.");
  clock = 105_000;
  streaming._turnSpeechEndAt = 104_500;
  partial("Hello there. How are");
  clock = 107_600;
  streaming._turnSpeechEndAt = 107_000;
  partial("Hello there. How are you doing? Great");
  clock = 115_000;
  final("Hello there. How are you doing? Great thanks.");

  assert.deepEqual(finals[0].sentenceTimings, [
    // Stamped with audio time when the partial ended at the sentence, not wall clock.
    { charEnd: "Hello there.".length, atMs: 101_000 },
    { charEnd: "Hello there. How are you doing?".length, atMs: 107_000 },
  ]);
});

test("a revised partial drops moved anchors without re-stamping buried sentences, and turns reset cleanly", () => {
  let clock = 100_000;
  const { streaming, finals, partial, final } = meetingTurn(() => clock);

  partial("Yes. No. Maybe so");
  clock = 103_000;
  partial("Yes, no, maybe so. And then");
  final("Yes, no, maybe so. And then we left.");
  assert.deepEqual(finals[0].sentenceTimings, [{ charEnd: 18, atMs: 103_000 }]);

  // "3." looked like a sentence end until the next partial; the final text says otherwise.
  partial("It costs 3.");
  partial("It costs 3.5 dollars today");
  final("It costs 3.5 dollars today");
  assert.equal(finals[1].sentenceTimings, null);

  // A prefix revision late in a long turn must not re-stamp earlier sentences with current time.
  clock = 104_000;
  partial("first sentence here.");
  clock = 108_000;
  partial("first sentence here. Second sentence here.");
  clock = 129_000;
  partial(
    "First sentence here. Second sentence here. And now the second speaker has been talking for a long time without stopping"
  );
  final(
    "First sentence here. Second sentence here. And now the second speaker has been talking for a long time without stopping."
  );
  assert.equal(finals[2].sentenceTimings, null);

  // Final text that diverges while keeping the exact same sentence-end offset (10)
  // drops the stale anchor via _keepSentenceAnchorsWithin(finalText).
  clock = 131_000;
  partial("Alpha one.");
  clock = 135_000;
  partial("Alpha one. Delta two");
  final("Bravo two. Charlie three.");
  assert.equal(finals[3].sentenceTimings, null);

  // generationComplete clears anchors even when the next turn starts with the exact same sentence.
  clock = 140_000;
  partial("Yes.");
  partial("Yes. First turn.");
  streaming.handleMessage(JSON.stringify({ serverContent: { generationComplete: true } }));
  clock = 150_000;
  partial("Yes.");
  final("Yes. Second turn.");
  assert.deepEqual(finals[4].sentenceTimings, [{ charEnd: 4, atMs: 150_000 }]);

  // Unfinalized open turn flushed on disconnect still carries its recorded sentenceTimings.
  clock = 160_000;
  partial("Tail sentence one.");
  clock = 164_000;
  partial("Tail sentence one. Tail two");
  streaming._emitOpenTurnTail();
  assert.deepEqual(finals[5].sentenceTimings, [
    { charEnd: "Tail sentence one.".length, atMs: 160_000 },
  ]);
});

test("dictation finals carry no sentence times", () => {
  const streaming = new GeminiLiveStreaming();
  const calls = [];
  streaming.onFinalTranscript = (...args) => calls.push(args);
  streaming.handleMessage(
    JSON.stringify({ serverContent: { interimInputTranscription: { text: "One. Two" } } })
  );
  streaming.handleMessage(
    JSON.stringify({ serverContent: { inputTranscription: { text: "One. Two." } } })
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0][3], undefined);
});

test("online speakerDiarization extension: sent only on gateway, omitted on direct Google/BYOK URLs, maps captureClock offsets, and carries seedSpeakers across 55m rotation", async () => {
  const makeVec192 = (axis) => {
    const vec = new Float32Array(192);
    vec[axis] = 1;
    return vec;
  };
  const vec0 = makeVec192(0);
  const vec1 = makeVec192(1);
  const encodeVec = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");

  // 1) Direct BYOK and direct Google constrained URLs MUST NEVER include setup.speakerDiarization!
  const directClient = new GeminiLiveStreaming();
  directClient.speakerDiarizationOptions = { enabled: true, maxSpeakers: 6 };
  const byokSetup = directClient._buildSetupMessage({
    mode: "byok",
    token: "AIzaDirectKey1234567890",
    speakerDiarizationOptions: { enabled: true, maxSpeakers: 6 },
  });
  assert.equal(byokSetup.setup.speakerDiarization, undefined, "never sent on BYOK Google URL");

  const constrainedSetup = directClient._buildSetupMessage({
    mode: "openwhispr",
    token: "ya29.direct_constrained_token_12345",
    speakerDiarizationOptions: { enabled: true, maxSpeakers: 6 },
  });
  assert.equal(
    constrainedSetup.setup.speakerDiarization,
    undefined,
    "never sent on direct Google constrained URL without gatewayUrl"
  );

  // 2) Gateway WebSocket session: sends setup.speakerDiarization, activates on setupComplete,
  // maps speakerIdentification offsets via captureClock, fires onSpeakerSummary, and carries
  // seedSpeakers forward on _rotateGatewaySocket()!
  let clock = 1_700_000_000_000;
  const setupMessages = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has(GEMINI_GATEWAY_PROTOCOL) ? GEMINI_GATEWAY_PROTOCOL : false,
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const gatewayUrl = `ws://127.0.0.1:${port}/ws`;

  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.setup) {
        setupMessages.push(msg.setup);
        socket.send(
          JSON.stringify({
            setupComplete: {
              speakerDiarization: {
                enabled: true,
                maxSpeakers: msg.setup.speakerDiarization?.maxSpeakers ?? 7,
              },
            },
          })
        );
        if (setupMessages.length === 1) {
          socket.send(
            JSON.stringify({
              serverContent: {
                speakerIdentification: {
                  speakerId: "speaker_0",
                  startOffsetMs: 1000,
                  endOffsetMs: 3500,
                  speechStartOffsetMs: 1250,
                  speechEndOffsetMs: 3250,
                  embedding: encodeVec(vec0),
                  tentative: false,
                  retroactive: false,
                  rejudged: false,
                },
              },
            })
          );
          socket.send(
            JSON.stringify({
              serverContent: {
                speakerSummary: {
                  speakers: [
                    { speakerId: "speaker_1", embedding: encodeVec(vec1), durationSec: 4.2 },
                  ],
                },
              },
            })
          );
        }
        return;
      }
      if (msg.realtimeInput?.audioStreamEnd) {
        socket.send(JSON.stringify({ serverContent: { generationComplete: true } }));
      }
    });
  });

  try {
    const client = new GeminiLiveStreaming({ now: () => clock });
    const readyEvents = [];
    const speakerEvents = [];
    const summaryEvents = [];
    client.onGatewaySpeakerDiarizationReady = (info) => readyEvents.push(info);
    client.onSpeakerIdentification = (ev) => speakerEvents.push(ev);
    client.onSpeakerSummary = (sum) => summaryEvents.push(sum);

    // Buffer first 24kHz chunk with capturedAt = clock + 500 before connect finishes so captureClock.firstSampleAt = clock + 500!
    client.beginConnecting({ inputSampleRate: 24000 });
    const fiveSeconds24k = Buffer.alloc(24000 * 2 * 5);
    client.sendAudio(fiveSeconds24k, clock + 500);

    await client.connect({
      mode: "openwhispr",
      token: "valid_gateway_token_1234567890",
      gatewayUrl,
      meetingMode: true,
      inputSampleRate: 24000,
      speakerDiarizationOptions: { enabled: true, maxSpeakers: 5 },
      refreshToken: async () => ({
        token: "rotated_gateway_token_1234567890",
        gatewayUrl,
      }),
    });

    assert.equal(client.isGateway, true);
    assert.equal(client.gatewaySpeakerDiarizationActive, true);
    assert.deepEqual(setupMessages[0].speakerDiarization, {
      enabled: true,
      maxSpeakers: 5,
    });
    assert.equal(readyEvents.length, 1);

    // Wait a tick for post-setupComplete messages to process after cold-start flush sets captureClock.firstSampleAt.
    client.handleMessage(
      JSON.stringify({
        serverContent: {
          speakerIdentification: {
            speakerId: "speaker_0",
            startOffsetMs: 1000,
            endOffsetMs: 3500,
            speechStartOffsetMs: 1250,
            speechEndOffsetMs: 3250,
            embedding: encodeVec(vec0),
            tentative: false,
            retroactive: true,
            rejudged: false,
          },
        },
      })
    );

    const lastIdent = speakerEvents.at(-1);
    const expectedOriginMs = clock + 500;
    assert.equal(lastIdent.speakerId, "speaker_0");
    assert.equal(lastIdent.startTimeSec, (expectedOriginMs + 1000) / 1000);
    assert.equal(lastIdent.endTimeSec, (expectedOriginMs + 3500) / 1000);
    assert.equal(lastIdent.speechStartTimeSec, (expectedOriginMs + 1250) / 1000);
    assert.equal(lastIdent.speechEndTimeSec, (expectedOriginMs + 3250) / 1000);
    assert.ok(lastIdent.embedding instanceof Float32Array);
    assert.equal(lastIdent.embedding.length, 192);
    assert.equal(lastIdent.embedding[0], 1);
    assert.equal(lastIdent.retroactive, true);
    assert.equal(summaryEvents.length, 1);

    // Rotate socket at 55m (_rotateGatewaySocket): new socket setup.speakerDiarization.seedSpeakers
    // automatically carries forward both speaker_0 and speaker_1 centroids!
    clock += 55 * 60 * 1000;
    await client._rotateGatewaySocket();
    assert.equal(setupMessages.length, 2);
    assert.equal(setupMessages[1].speakerDiarization.enabled, true);
    assert.equal(setupMessages[1].speakerDiarization.maxSpeakers, 5);
    assert.deepEqual(setupMessages[1].speakerDiarization.seedSpeakers, [
      { speakerId: "speaker_0", embedding: encodeVec(vec0) },
      { speakerId: "speaker_1", embedding: encodeVec(vec1) },
    ]);

    await client.disconnect({ commit: false });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
