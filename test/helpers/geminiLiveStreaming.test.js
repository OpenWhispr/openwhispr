const test = require("node:test");
const assert = require("node:assert/strict");
const { WebSocketServer } = require("ws");

const {
  GeminiLiveStreaming,
  buildGeminiLiveUrl,
  closeFrameError,
  MAX_MEETING_COMPLETED_SEGMENTS,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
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
    // A failed assertion must not leave a socket open that close() waits on.
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
}

const audioFrames = (received) => received.filter((message) => message.realtimeInput?.audio);

test("live registry IDs reach the Gemini setup message", async (t) => {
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
  });
});

test("url: the user's key opens Google's Live method directly", () => {
  assert.equal(
    buildGeminiLiveUrl({ token: "AI-KEY" }),
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AI-KEY"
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
  // A model left over from another provider is an OpenAI id.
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

test("errors: a 1011 close is never retried (there is no token to re-mint)", async () => {
  await withServer(
    async ({ streaming, urls }) => {
      await assert.rejects(
        streaming.connect({ token: "key", mode: "byok" }),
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
    await streaming.connect({ token: "tok-1", mode: "byok" });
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

test("continuous speech force-rotates at SESSION_FORCE_ROTATE_AGE_MS", async () => {
  let clock = 3_000_000;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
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

  const streaming = new GeminiLiveStreaming({ now: () => clock });
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}/ws`;
  try {
    await streaming.connect({ mode: "byok", token: "byok-key" });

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
    assert.deepEqual(conn1StreamEnds, [{ audioStreamEnd: true }]);

    streaming.sendAudio(LOUD_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const finalized = await streaming.finalizeAndWait();
    assert.equal(finalized.text, "Talking nonstop without pause. Still going after rotation.");
  } finally {
    streaming.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a stop during an in-flight rotation waits for it and keeps the audio buffered meanwhile", async () => {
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
    assert.deepEqual(byokStreamEnds, [{ audioStreamEnd: true }]);
    assert.equal(stopped.text, "BYOK nonstop. Buffered during rotation.");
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

test("meeting mode: downsamples 24k->16k, flushes tail on stop without double-emitting, strips restated suffixes, and asks for renewal past 8.5 min", async () => {
  let clock = 10_000_000;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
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

  const streaming = new GeminiLiveStreaming({ now: () => clock });
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}/ws`;
  const finals = [];
  const partials = [];
  let expiredCalls = 0;
  streaming.onFinalTranscript = (text, ts) => finals.push({ text, ts });
  streaming.onPartialTranscript = (text) => partials.push(text);
  streaming.onSessionExpired = () => expiredCalls++;

  try {
    await streaming.connect({
      mode: "byok",
      token: "byok-key",
      meetingMode: true,
      inputSampleRate: 24000,
      streamLabel: "mic",
      keyterms: ["LocalWhispr", "Priya Nair"],
    });

    assert.deepEqual(received[0].setup.inputAudioTranscription, {
      mode: "VERBATIM",
      customVocabulary: ["LocalWhispr", "Priya Nair"],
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

    // A meeting never rotates its own socket: past 8.5 minutes it asks the
    // meeting layer for a renewal, once, and keeps sending meanwhile.
    clock += SESSION_ROTATE_AGE_MS + 60_000;
    const tailSpeech = makeSinePcm16(24000, 900, 50, 12000);
    assert.equal(sendMeetingStreamingAudio(streaming, tailSpeech, 500_000 + 600_000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 1, "the meeting layer reconnects, not the client");
    assert.equal(expiredCalls, 1);
    const tinyCheck = Buffer.alloc(2, 0);
    assert.equal(sendMeetingStreamingAudio(streaming, tinyCheck, 500_000 + 600_050), true);
    assert.equal(expiredCalls, 1, "renewal is asked for once");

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

test("GeminiLiveStreaming anchors speech offsets to captureClock.firstSampleAt rather than stale sessionStartedAt", () => {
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
  const transient1011 = closeFrameError(1011, "Upstream unavailable");
  assert.equal(transient1011.code, "TRANSIENT_CLOSE");
  assert.equal(transient1011.networkCode, "UPSTREAM_UNAVAILABLE");

  const auth1011 = closeFrameError(1011, "Token expired");
  assert.equal(auth1011.code, "AUTH_EXPIRED");
  assert.equal(auth1011.networkCode, undefined);

  const drop1006 = closeFrameError(1006, "");
  assert.equal(drop1006.networkCode, "ECONNRESET");

  const restart1012 = closeFrameError(1012, "Service restart");
  assert.equal(restart1012.networkCode, "UPSTREAM_UNAVAILABLE");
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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sendContent = (socket, serverContent) => socket.send(JSON.stringify({ serverContent }));
const isLoud = (message) =>
  Boolean(message.realtimeInput?.audio) &&
  Buffer.from(message.realtimeInput.audio.data, "base64")[0] === LOUD_FRAME[0];

// Every loud frame is heard as an open partial, and a stream end finalizes it,
// so a transcript names the socket that heard each part.
const hearing = (onAudio) => (socket, message, conn) => {
  if (message.setup) return socket.send(JSON.stringify({ setupComplete: {} }));
  if (isLoud(message)) {
    sendContent(socket, { interimInputTranscription: { text: `heard on ${conn}` } });
    onAudio?.(socket, conn);
  }
  if (message.realtimeInput?.audioStreamEnd) {
    sendContent(socket, { inputTranscription: { text: `Heard on ${conn}.` } });
    sendContent(socket, { generationComplete: true });
  }
};

const watchLoss = (streaming) => {
  const seen = { errors: [], sessionEnds: [] };
  streaming.onError = (error) => seen.errors.push(error.message);
  streaming.onSessionEnd = (data) => seen.sessionEnds.push(data);
  return seen;
};

test("a warm socket is retired before Google's 120s close for sending no audio", () => {
  assert.ok(MAX_WARM_SOCKET_AGE_MS <= 90 * 1000);
});

for (const code of [1006, 1008, 1011]) {
  test(`a session dropped mid-dictation with ${code} is reported once and never redialed`, async () => {
    await withServer(
      async ({ streaming, urls }) => {
        const seen = watchLoss(streaming);
        await streaming.connect({ token: "t", mode: "byok" });
        assert.equal(streaming.connectionLost, false);
        streaming.sendAudio(LOUD_FRAME);
        await wait(80);

        assert.equal(urls.length, 1, "a second socket would hide the audio lost with the first");
        assert.deepEqual(seen.sessionEnds, [{ text: "heard on 1" }]);
        assert.deepEqual(seen.errors, [`Connection lost (code: ${code})`]);
        assert.equal(streaming.connectionLost, true);
        assert.equal(streaming.sendAudio(LOUD_FRAME), false);
        assert.deepEqual(await streaming.disconnect(), { text: "heard on 1" });
      },
      hearing((socket) =>
        setTimeout(() => (code === 1006 ? socket.terminate() : socket.close(code)), 15)
      )
    );
  });
}

const goAwayServer = (timeLeft) => {
  let first;
  return {
    script: (socket, message, conn) => {
      first ??= socket;
      hearing()(socket, message, conn);
    },
    announce: () => first.send(JSON.stringify({ goAway: timeLeft === null ? {} : { timeLeft } })),
    endTurn: () => {
      sendContent(first, { inputTranscription: { text: "Heard on 1." } });
      sendContent(first, { generationComplete: true });
    },
  };
};

test("goAway: the dictation moves to a new socket at the next pause, not mid-sentence", async () => {
  const server = goAwayServer("50s");
  await withServer(async ({ streaming, urls }) => {
    const seen = watchLoss(streaming);
    await streaming.connect({ token: "t", mode: "byok" });
    streaming.sendAudio(LOUD_FRAME);
    await wait(20);
    server.announce();
    await wait(20);

    assert.equal(streaming.sendAudio(LOUD_FRAME), true, "still speaking");
    assert.equal(streaming.sendAudio(FRAME), true, "the turn is still open");
    await wait(20);
    server.endTurn();
    await wait(20);
    assert.equal(streaming.sendAudio(FRAME), false, "the pause starts the move");
    await wait(40);

    assert.equal(urls.length, 2);
    assert.equal(streaming.sendAudio(LOUD_FRAME), true);
    await wait(20);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1. Heard on 2." });
    assert.deepEqual(seen, { errors: [], sessionEnds: [] });
  }, server.script);
});

test("goAway: speech that never pauses moves shortly before the notice runs out", async () => {
  const server = goAwayServer("50s");
  await withServer(async ({ streaming, urls }) => {
    let clock = 1_000_000;
    streaming._now = () => clock;
    await streaming.connect({ token: "t", mode: "byok" });
    streaming.sendAudio(LOUD_FRAME);
    await wait(20);
    server.announce();
    await wait(20);

    clock += 44_000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), true);
    clock += 2_000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), false);
    await wait(60);
    assert.equal(urls.length, 2);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1. Heard on 2." });
  }, server.script);
});

test("goAway: one that names no time moves on the next frame", async () => {
  const server = goAwayServer(null);
  await withServer(async ({ streaming, urls }) => {
    await streaming.connect({ token: "t", mode: "byok" });
    streaming.sendAudio(LOUD_FRAME);
    await wait(20);
    server.announce();
    await wait(20);
    assert.equal(streaming.sendAudio(LOUD_FRAME), false);
    await wait(60);
    assert.equal(urls.length, 2);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1. Heard on 2." });
  }, server.script);
});

test("goAway: before any speech, the recording keeps going but the socket is not reused", async () => {
  const server = goAwayServer("50s");
  await withServer(async ({ streaming }) => {
    const seen = watchLoss(streaming);
    await streaming.connect({ token: "t", mode: "byok" });
    await wait(20);
    assert.equal(streaming.isWarmReusable(), true);
    server.announce();
    await wait(20);

    assert.equal(streaming.isWarmReusable(), false);
    for (let i = 0; i < 20; i++) assert.equal(streaming.sendAudio(LOUD_FRAME), true);
    await wait(20);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1." });
    assert.deepEqual(seen, { errors: [], sessionEnds: [] });

    await streaming.connect({ token: "t", mode: "byok" });
    assert.equal(streaming.isWarmReusable(), true, "the notice belonged to the old socket");
  }, server.script);
});

test("goAway: a meeting hands over to its own reconnect", async () => {
  const server = goAwayServer("50s");
  await withServer(async ({ streaming, urls }) => {
    const expired = [];
    streaming.onSessionExpired = (info) => expired.push(info);
    const seen = watchLoss(streaming);
    await streaming.connect({ token: "t", mode: "byok", meetingMode: true, sampleRate: 24000 });
    streaming.sendAudio(Buffer.alloc(2400, 0x20));
    await wait(20);
    server.announce();
    await wait(30);
    assert.deepEqual(expired, [{ proactive: true }]);
    assert.deepEqual(seen, { errors: [], sessionEnds: [] });
    assert.equal(urls.length, 1, "the meeting layer reconnects, not the client");
  }, server.script);
});

// A session whose rotation waits for a redial the test holds: the second
// socket gets its setupComplete only when the test releases it.
async function withHeldRotation(run, { holdConnections = [2] } = {}) {
  const held = [];
  // Releases the first redial the server held; a socket closed since gets nothing.
  const releaseRedial = () => {
    const socket = held.shift();
    if (socket?.readyState === 1) socket.send(JSON.stringify({ setupComplete: {} }));
  };
  const script = (socket, message, conn) => {
    if (message.setup && holdConnections.includes(conn)) {
      held.push(socket);
      return;
    }
    hearing()(socket, message, conn);
  };
  await withServer(async ({ streaming, received, urls }) => {
    let offset = 0;
    streaming._now = () => Date.now() + offset;
    const seen = watchLoss(streaming);
    await streaming.connect({ token: "key", mode: "byok" });
    streaming.sendAudio(LOUD_FRAME);
    await wait(20);
    offset = SESSION_FORCE_ROTATE_AGE_MS + 1000;
    assert.equal(streaming.sendAudio(LOUD_FRAME), false);
    await wait(30);
    assert.equal(streaming.isRotating, true);
    await run({ streaming, received, urls, seen, releaseRedial });
  }, script);
}

test("rotation: audio waits up to 10s for the next socket and arrives in full", async () => {
  await withHeldRotation(async ({ streaming, received, urls, seen, releaseRedial }) => {
    const sentBefore = audioFrames(received).length;
    for (let i = 0; i < 199; i++) streaming.sendAudio(LOUD_FRAME);
    assert.equal(streaming.isRotating, true);
    releaseRedial();
    await wait(60);
    assert.equal(urls.length, 2);
    assert.equal(audioFrames(received).length - sentBefore, 200);
    assert.deepEqual(seen.errors, []);
    assert.equal(streaming.connectionLost, false);
  });
});

test("rotation: one that outlasts its buffer reports the loss instead of dropping audio", async () => {
  await withHeldRotation(async ({ streaming, urls, seen, releaseRedial }) => {
    for (let i = 0; i < 260; i++) streaming.sendAudio(LOUD_FRAME);
    assert.deepEqual(seen.errors, ["Session rotation outlasted its audio buffer"]);
    assert.equal(streaming.connectionLost, true);
    releaseRedial();
    await wait(50);
    assert.equal(urls.length, 2, "nothing dials again");
    assert.equal(streaming.isConnected, false, "the held redial was closed");
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1." });
  });
});

test("rotation: a stop waits 3s at most for a hung redial, then reports the loss", async () => {
  await withHeldRotation(async ({ streaming, urls, seen, releaseRedial }) => {
    const startedAt = Date.now();
    await streaming.finalizeAndWait();
    const waitedMs = Date.now() - startedAt;
    assert.ok(waitedMs >= 2900 && waitedMs < 4500, `waited ${waitedMs}ms`);
    assert.equal(streaming.connectionLost, true);
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1." });
    releaseRedial();
    await wait(50);
    assert.equal(urls.length, 2, "nothing dials again");
    assert.equal(streaming.isConnected, false);
  });
});

test("rotation: a cancel ends at once, and its held redial never touches the next dictation", async () => {
  await withHeldRotation(async ({ streaming, urls, seen, releaseRedial }) => {
    const startedAt = Date.now();
    await streaming.disconnect({ commit: false });
    assert.ok(Date.now() - startedAt < 500);
    assert.deepEqual(seen.errors, []);

    await streaming.connect({ token: "next", mode: "byok" });
    const socket = streaming.ws;
    releaseRedial();
    await wait(50);
    assert.equal(urls.length, 3);
    assert.equal(streaming.ws, socket);
    assert.equal(streaming.isConnected, true);
    assert.equal(streaming.isRotating, false);
    streaming.sendAudio(LOUD_FRAME);
    await wait(20);
    assert.deepEqual(await streaming.disconnect(), { text: "Heard on 3." });
  });
});

test("rotation: a cancelled one settling late leaves the next dictation's rotation running", async () => {
  await withHeldRotation(
    async ({ streaming, releaseRedial }) => {
      await streaming.disconnect({ commit: false });
      await streaming.connect({ token: "next", mode: "byok" });
      void streaming._rotateBeforeSessionCap();
      await wait(30);
      releaseRedial();
      await wait(30);
      assert.equal(streaming.isRotating, true);
      await streaming.disconnect({ commit: false });
    },
    { holdConnections: [2, 4] }
  );
});

test("rotation: a refused redial reports the loss with the text heard so far", async () => {
  await withServer(
    async ({ streaming, urls }) => {
      let clock = 1_000_000;
      streaming._now = () => clock;
      const seen = watchLoss(streaming);
      await streaming.connect({ token: "t", mode: "byok" });
      streaming.sendAudio(LOUD_FRAME);
      await wait(20);
      clock += SESSION_FORCE_ROTATE_AGE_MS + 1000;
      streaming.sendAudio(LOUD_FRAME);
      await wait(80);
      assert.equal(urls.length, 2);
      assert.equal(seen.errors.length, 1);
      assert.equal(streaming.connectionLost, true);
      assert.equal(streaming.isRotating, false);
      assert.deepEqual(await streaming.disconnect(), { text: "Heard on 1." });
    },
    (socket, message, conn) => {
      if (conn > 1) return socket.close(1011, "unavailable");
      hearing()(socket, message, conn);
    }
  );
});

for (const [how, expected] of [
  ["closes", "Connection lost (code: 1006)"],
  ["errors", "read ECONNRESET"],
]) {
  test(`rotation: an outgoing socket that ${how} before its last final reports the loss`, async () => {
    await withServer(
      async ({ streaming, urls }) => {
        let clock = 1_000_000;
        streaming._now = () => clock;
        const seen = watchLoss(streaming);
        await streaming.connect({ token: "t", mode: "byok" });
        streaming.sendAudio(LOUD_FRAME);
        await wait(20);
        clock += SESSION_FORCE_ROTATE_AGE_MS + 1000;
        streaming.sendAudio(LOUD_FRAME);
        if (how === "errors") streaming.ws.emit("error", new Error("read ECONNRESET"));
        await wait(80);
        assert.equal(urls.length, 1);
        assert.deepEqual(seen.errors, [expected]);
        assert.equal(streaming.isRotating, false);
        assert.deepEqual(await streaming.disconnect(), { text: "heard on 1" });
      },
      (socket, message, conn) => {
        if (message.realtimeInput?.audioStreamEnd) return how === "closes" && socket.terminate();
        hearing()(socket, message, conn);
      }
    );
  });
}

test("setup: SMART mode only applies to dictation, never meetings", () => {
  const streaming = new GeminiLiveStreaming();
  assert.equal(
    streaming.buildSetupMessage({
      mode: "byok",
      model: "gemini-transcribe-live-1",
      geminiMode: "smart",
    }).setup.inputAudioTranscription.mode,
    "SMART"
  );
  assert.equal(
    streaming.buildSetupMessage({
      mode: "byok",
      model: "gemini-transcribe-live-1",
      geminiMode: "verbatim",
    }).setup.inputAudioTranscription.mode,
    "VERBATIM"
  );
  assert.equal(
    streaming.buildSetupMessage({
      mode: "byok",
      model: "gemini-transcribe-live-1",
      geminiMode: "smart",
      meetingMode: true,
    }).setup.inputAudioTranscription.mode,
    "VERBATIM"
  );
});

test("smart mode: inputTranscription replaces cumulative transcript and handles empty clear", async () => {
  const finals = [];
  const partials = [];
  const sockets = [];
  await withServer(
    async ({ streaming, received }) => {
      streaming.onPartialTranscript = (text) => partials.push(text);
      streaming.onFinalTranscript = (text) => finals.push(text);
      await streaming.connect({
        token: "t",
        mode: "byok",
        model: "gemini-transcribe-live-1",
        geminiMode: "smart",
      });
      assert.equal(received[0].setup.inputAudioTranscription.mode, "SMART");

      const socket = sockets[0];
      socket.send(
        JSON.stringify({
          serverContent: { interimInputTranscription: { text: "um let us meet tuesday" } },
        })
      );
      socket.send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Let's meet Tuesday." },
            generationComplete: true,
          },
        })
      );
      // Turn 2: self-correction returns full cumulative replacement, not a delta.
      socket.send(
        JSON.stringify({
          serverContent: { interimInputTranscription: { text: "actually no wednesday" } },
        })
      );
      socket.send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Let's meet Wednesday." },
            turnComplete: true,
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.getFullTranscript(), "Let's meet Wednesday.");
      assert.deepEqual(finals, ["Let's meet Tuesday.", "Let's meet Wednesday."]);
      assert.deepEqual(partials, ["um let us meet tuesday", "actually no wednesday"]);

      // Turn 3: voice edit clears all text (inputTranscription present with unset text).
      socket.send(
        JSON.stringify({
          serverContent: {
            inputTranscription: {},
            generationComplete: true,
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.getFullTranscript(), "");
      assert.deepEqual(finals, ["Let's meet Tuesday.", "Let's meet Wednesday.", ""]);

      await streaming.disconnect({ commit: false });
    },
    (socket, message) => {
      if (message.setup) {
        sockets.push(socket);
        socket.send(JSON.stringify({ setupComplete: {} }));
      }
    }
  );
});

test("smart mode: socket rotation preserves pre-rotation transcript segments", async () => {
  const sockets = [];
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({
        token: "t",
        mode: "byok",
        model: "gemini-transcribe-live-1",
        geminiMode: "smart",
      });

      sockets[0].send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "First paragraph." },
            generationComplete: true,
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(streaming.getFullTranscript(), "First paragraph.");

      await streaming._rotateBeforeSessionCap();
      assert.equal(sockets.length, 2);

      // New socket starts with empty server context; its cumulative turns must not erase socket 0.
      sockets[1].send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Second paragraph draft." },
            generationComplete: true,
          },
        })
      );
      sockets[1].send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Second paragraph final." },
            generationComplete: true,
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming.getFullTranscript(), "First paragraph. Second paragraph final.");
      await streaming.disconnect({ commit: false });
    },
    (socket, message) => {
      if (message.setup) {
        sockets.push(socket);
        socket.send(JSON.stringify({ setupComplete: {} }));
      }
    }
  );
});

test("smart mode: _openTurnText preserves literal partial without stripping committed Smart prefix", async () => {
  const sockets = [];
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({
        token: "t",
        mode: "byok",
        model: "gemini-transcribe-live-1",
        geminiMode: "smart",
      });

      const socket = sockets[0];
      socket.send(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Hello" },
            generationComplete: true,
          },
        })
      );
      socket.send(
        JSON.stringify({
          serverContent: {
            interimInputTranscription: { text: "Hello again" },
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(streaming._openTurnText(), "Hello again");
      assert.equal(streaming.getFullTranscript(), "Hello Hello again");
      await streaming.disconnect({ commit: false });
    },
    (socket, message) => {
      if (message.setup) {
        sockets.push(socket);
        socket.send(JSON.stringify({ setupComplete: {} }));
      }
    }
  );
});

test("smart mode: turnComplete settles Smart turns, ignores trailing duplicate after generationComplete, and tolerates non-string text", async () => {
  let socketRef;
  await withServer(
    async ({ streaming }) => {
      await streaming.connect({
        token: "t",
        mode: "byok",
        model: "gemini-transcribe-live-1",
        geminiMode: "smart",
      });

      // Turn 1 ends with generationComplete; a loud frame reopens Turn 2 before Turn 1's
      // delayed turnComplete arrives — the delayed turnComplete must not re-close Turn 2.
      streaming.handleMessage(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "First turn." },
            generationComplete: true,
          },
        })
      );
      assert.equal(streaming._turnEnded, true);
      streaming._turnEnded = false;
      streaming.handleMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
      assert.equal(streaming._turnEnded, false);

      // Once that single trailing turnComplete is consumed, a subsequent textless Turn 2
      // closing on turnComplete must still settle cleanly.
      streaming.handleMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
      assert.equal(streaming._turnEnded, true);

      // When generationComplete and turnComplete arrive in the same frame, a subsequent
      // textless turn closing with turnComplete must also settle cleanly.
      streaming.handleMessage(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Combined frame." },
            generationComplete: true,
            turnComplete: true,
          },
        })
      );
      streaming._turnEnded = false;
      streaming.handleMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
      assert.equal(streaming._turnEnded, true);

      // Non-string text must not throw or prevent turnComplete in the same frame from settling.
      streaming.handleMessage(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: 123 },
            turnComplete: true,
          },
        })
      );
      assert.equal(streaming._turnEnded, true);
      assert.equal(streaming.getFullTranscript(), "");

      // Standalone turnComplete resolves finalizeAndWait after audioStreamEnd.
      streaming.sendAudio(Buffer.alloc(1600, 0x20));
      const result = await streaming.finalizeAndWait();
      assert.equal(result.text, "Settled via turnComplete.");
      await streaming.disconnect({ commit: false });
    },
    (socket, message) => {
      if (message.setup) {
        socketRef = socket;
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (message.realtimeInput?.audioStreamEnd) {
        socketRef.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "Settled via turnComplete." },
              turnComplete: true,
            },
          })
        );
      }
    }
  );
});

test("meeting mode: ignores turnComplete so Turn 2 sentence anchors and timestamps stay intact", () => {
  const streaming = new GeminiLiveStreaming();
  streaming.meetingMode = true;
  streaming._smartMode = false;
  streaming.handleMessage(
    JSON.stringify({
      serverContent: { interimInputTranscription: { text: "Second turn started." } },
    })
  );
  assert.ok(streaming._turnSpeechStartAt !== null);
  streaming.handleMessage(JSON.stringify({ serverContent: { turnComplete: true } }));
  assert.equal(streaming._turnEnded, false);
  assert.ok(streaming._turnSpeechStartAt !== null);
});
