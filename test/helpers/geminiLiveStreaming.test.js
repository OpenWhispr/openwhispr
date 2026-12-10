const test = require("node:test");
const assert = require("node:assert/strict");
const { WebSocketServer } = require("ws");

const {
  GeminiLiveStreaming,
  buildGeminiLiveUrl,
  isAllowedGeminiGatewayUrl,
  GEMINI_GATEWAY_PROTOCOL,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
} = require("../../src/helpers/geminiLiveStreaming");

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

test("an unexpected close hands the transcript over and reports the loss once", async () => {
  await withServer(
    async ({ streaming }) => {
      const errors = [];
      const sessionEnds = [];
      streaming.onError = (err) => errors.push(err.message);
      streaming.onSessionEnd = (data) => sessionEnds.push(data);

      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(FRAME);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // The open turn's partial is handed over with the finalized text.
      assert.deepEqual(sessionEnds, [{ text: "half a sentence and the rest" }]);
      // Distinct from the pre-ready failure, and without the raw server reason.
      assert.deepEqual(errors, ["Connection lost (code: 1011)"]);
      assert.equal(streaming.isConnected, false);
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
