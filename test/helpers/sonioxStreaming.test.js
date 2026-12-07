const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { removeFillers } = require("../../src/helpers/sonioxStreaming");

describe("removeFillers", () => {
  it("passes through normal text unchanged", () => {
    assert.equal(removeFillers("Hello world."), "Hello world.");
  });

  it("removes filler mid-sentence", () => {
    assert.equal(removeFillers("I uh think so"), "I think so");
  });

  it("removes filler with trailing comma mid-sentence", () => {
    assert.equal(removeFillers("I, um, think so"), "I think so");
  });

  it("removes filler after period and capitalizes next word", () => {
    assert.equal(removeFillers("done. Yyy, let me check"), "done. Let me check");
  });

  it("removes filler after question mark and capitalizes", () => {
    assert.equal(removeFillers("right? Eee, or maybe not"), "right? Or maybe not");
  });

  it("removes filler after exclamation mark and capitalizes", () => {
    assert.equal(removeFillers("wow! Um, that was great"), "wow! That was great");
  });

  it("preserves 'Hmm' as intentional expression", () => {
    assert.equal(removeFillers("really? Hmm. Maybe so."), "really? Hmm. Maybe so.");
  });

  it("removes multiple fillers in one text", () => {
    assert.equal(
      removeFillers("OK so let's try. Yyy, does it work? Um, or not? Eee, let me check again."),
      "OK so let's try. Does it work? Or not? Let me check again."
    );
  });

  it("removes filler at start of text and capitalizes", () => {
    assert.equal(removeFillers("Uh, so anyway"), "So anyway");
  });

  it("removes filler at end of text", () => {
    assert.equal(removeFillers("That's all um"), "That's all");
  });

  it("removes consecutive fillers", () => {
    assert.equal(removeFillers("Well uh um ok"), "Well ok");
  });

  it("handles text with only fillers", () => {
    assert.equal(removeFillers("Uh um mmm"), "");
  });

  it("handles empty string", () => {
    assert.equal(removeFillers(""), "");
  });

  it("is case-insensitive", () => {
    assert.equal(removeFillers("So UH yeah"), "So yeah");
    assert.equal(removeFillers("So UHH yeah"), "So yeah");
    assert.equal(removeFillers("So YYY yeah"), "So yeah");
  });

  it("handles filler variations with repeated letters", () => {
    assert.equal(removeFillers("So uhhh yeah"), "So yeah");
    assert.equal(removeFillers("So ummm yeah"), "So yeah");
    assert.equal(removeFillers("So hmmm yeah"), "So hmmm yeah");
    assert.equal(removeFillers("So eeeee yeah"), "So yeah");
    assert.equal(removeFillers("So yyyy yeah"), "So yeah");
  });

  // False positive protection: real words must NOT be removed

  it("preserves real words containing filler substrings", () => {
    assert.equal(removeFillers("The umbrella is here."), "The umbrella is here.");
    assert.equal(removeFillers("She is human."), "She is human.");
    assert.equal(removeFillers("Check the ohms."), "Check the ohms.");
    assert.equal(removeFillers("It is yummy."), "It is yummy.");
    assert.equal(removeFillers("Hot summer day."), "Hot summer day.");
  });

  it("preserves 'Oh' as a real exclamation", () => {
    assert.equal(removeFillers("Oh really?"), "Oh really?");
    assert.equal(removeFillers("Oh, that is nice."), "Oh, that is nice.");
    assert.equal(removeFillers("oh no!"), "oh no!");
    assert.equal(removeFillers("Hello. Oh, nice!"), "Hello. Oh, nice!");
  });

  it("preserves 'Ah' as a real exclamation", () => {
    assert.equal(removeFillers("Ah, I see."), "Ah, I see.");
    assert.equal(removeFillers("done. Ah, great."), "done. Ah, great.");
  });

  it("preserves short tokens like 'ee' and 'hm'", () => {
    assert.equal(removeFillers("I see ee in the code"), "I see ee in the code");
    assert.equal(removeFillers("Hm, interesting."), "Hm, interesting.");
  });

  // Unicode capitalization

  it("capitalizes Unicode letters after filler at sentence boundary", () => {
    assert.equal(
      removeFillers("done. Yyy, ćwiczenie. Eee, ósmy. Um, świetnie"),
      "done. Ćwiczenie. Ósmy. Świetnie"
    );
  });

  it("capitalizes accented Latin letters after filler", () => {
    assert.equal(removeFillers("bien. Um, él sabe"), "bien. Él sabe");
  });

  it("capitalizes Cyrillic letters after filler", () => {
    assert.equal(removeFillers("done. Uhh, это работает"), "done. Это работает");
  });

  it("does not capitalize mid-sentence after filler removal", () => {
    assert.equal(removeFillers("I uh think so"), "I think so");
    assert.equal(removeFillers("let's um try"), "let's try");
  });

  it("does not capitalize first letter when no leading filler was removed", () => {
    assert.equal(removeFillers("iPhone is great"), "iPhone is great");
  });

  // Realistic Soniox output

  it("handles realistic Soniox output with multiple fillers", () => {
    assert.equal(
      removeFillers(
        "OK so let me think. Yyy, does this work? Hmm. Maybe it does. Eee, let me check one more time."
      ),
      "OK so let me think. Does this work? Hmm. Maybe it does. Let me check one more time."
    );
  });

  // Sentence boundary preservation

  it("preserves period when filler is mid-sentence with comma before", () => {
    assert.equal(removeFillers("I think, uh. Let me check."), "I think. Let me check.");
  });

  it("preserves period with lowercase next word and capitalizes", () => {
    assert.equal(removeFillers("it works, um. but not always."), "it works. But not always.");
  });

  it("removes period when filler is standalone sentence", () => {
    assert.equal(removeFillers("really? Uh. Maybe so."), "really? Maybe so.");
  });

  it("removes period when filler is at end of text", () => {
    assert.equal(removeFillers("that is all uh."), "that is all");
  });
});

const http = require("node:http");
const net = require("node:net");
const { once } = require("node:events");
const { WebSocketServer } = require("ws");
const SonioxStreaming = require("../../src/helpers/sonioxStreaming");
const {
  sonioxLanguageHints,
  sonioxContextTerms,
  normalizeSonioxKeepAliveSeconds,
  buildConfigMessage,
  SONIOX_MAX_CONTEXT_JSON_CHARS,
} = SonioxStreaming;
const { PROVIDER_ERROR_CODES } = require("../../src/helpers/providerHttpErrors");

describe("Vietnamese text", () => {
  it("never cuts a word that ends in a filler after a diacritic letter", () => {
    assert.equal(removeFillers("Đum đum, chạy đi"), "Đum đum, chạy đi");
    assert.equal(removeFillers("Ừm, mình nói uh tiếng Việt"), "Ừm, mình nói tiếng Việt");
  });
});

describe("sonioxLanguageHints and keepAlive validation", () => {
  it("parses the hint list, strips control chars, and puts an explicit dictation language first", () => {
    assert.deepEqual(sonioxLanguageHints("auto", "vi, en"), ["vi", "en"]);
    assert.deepEqual(sonioxLanguageHints(undefined, "vi,en"), ["vi", "en"]);
    assert.deepEqual(sonioxLanguageHints("en-US", "vi en"), ["en", "vi"]);
    assert.deepEqual(sonioxLanguageHints("vi", ""), ["vi"]);
    assert.deepEqual(sonioxLanguageHints("auto", "Vietnamese, x"), []);
    assert.deepEqual(sonioxLanguageHints("auto", "vi\nen\r\nfr\0"), ["vi", "en", "fr"]);
  });

  it("normalizes keepAliveSeconds to allowed values only", () => {
    for (const valid of [0, 30, 60, 120, 300]) {
      assert.equal(normalizeSonioxKeepAliveSeconds(valid), valid);
      assert.equal(normalizeSonioxKeepAliveSeconds(String(valid)), valid);
    }
    for (const invalid of [-1, 15, 301, 999999, "60\nfoo", "abc", NaN, Infinity, undefined, null]) {
      assert.equal(normalizeSonioxKeepAliveSeconds(invalid), 0, String(invalid));
    }
  });
});

describe("sonioxContextTerms", () => {
  it("trims, removes control chars, drops empties, and deduplicates case-insensitively", () => {
    assert.deepEqual(
      sonioxContextTerms(["  OpenWhispr  ", "", "   ", "openwhispr", "Soniox\nAPI", 42, "Orca"]),
      ["OpenWhispr", "Soniox API", "Orca"]
    );
  });

  it("caps serialized context.terms safely below Soniox's 10,000-char limit", () => {
    const huge = Array.from({ length: 600 }, (_, i) => `CustomDictionaryTermNumber${i}_LongSuffix`);
    const capped = sonioxContextTerms(huge);
    assert.ok(capped.length > 0 && capped.length < huge.length);
    const jsonLen = JSON.stringify({ terms: capped }).length;
    assert.ok(jsonLen <= SONIOX_MAX_CONTEXT_JSON_CHARS, `expected <= 8000, got ${jsonLen}`);
    assert.ok(jsonLen < 10000);
  });

  it("skips a single oversized term without dropping subsequent valid terms", () => {
    const giant = "x".repeat(12000);
    assert.deepEqual(sonioxContextTerms([giant, "OpenWhispr"]), ["OpenWhispr"]);
  });
});

describe("buildConfigMessage", () => {
  it("identifies languages, never translates, normalizes terms, and carries the key nowhere", () => {
    const config = buildConfigMessage({
      languageHints: ["vi", "en"],
      terms: [" Orca ", "orca", ""],
    });
    assert.deepEqual(config, {
      model: "stt-rt-v6",
      audio_format: "pcm_s16le",
      sample_rate: 16000,
      num_channels: 1,
      enable_language_identification: true,
      language_hints: ["vi", "en"],
      context: { terms: ["Orca"] },
    });
  });
});

// Loopback Soniox: answers audio with a provisional token, and finalize with
// final tokens and <fin>.
async function withSonioxServer(run, { onMessage } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const sessions = [];
  server.on("connection", (socket, request) => {
    const session = {
      auth: request.headers.authorization,
      config: null,
      audioBytes: 0,
      ended: false,
    };
    sessions.push(session);
    socket.on("message", (data, isBinary) => {
      if (onMessage?.(socket, data, isBinary, session)) return;
      if (isBinary) {
        session.audioBytes += data.length;
        socket.send(JSON.stringify({ tokens: [{ text: "Xin", is_final: false }] }));
        return;
      }
      const text = data.toString();
      if (text === "") {
        session.ended = true;
        return;
      }
      const message = JSON.parse(text);
      if (!session.config) session.config = message;
      else if (message.type === "finalize") {
        socket.send(
          JSON.stringify({
            tokens: [
              { text: "Xin", is_final: true },
              { text: " chào", is_final: true },
              { text: " uh", is_final: true },
              { text: " Orca.", is_final: true },
              { text: "<fin>", is_final: true },
            ],
          })
        );
      }
    });
  });
  try {
    await run(`ws://127.0.0.1:${server.address().port}`, sessions);
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withRejectingHttpServer(status, body, headers, run) {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`ws://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("SonioxStreaming session", () => {
  it("throws a classified API_KEY_MISSING error when apiKey is empty", async () => {
    const streaming = new SonioxStreaming();
    await assert.rejects(
      streaming.connect({ apiKey: "" }),
      (err) =>
        err.code === PROVIDER_ERROR_CODES.KEY_MISSING &&
        err.surface === "transcription" &&
        err.settingsTarget === "speechToText"
    );
  });

  it("sends the key as a header, buffers a cold start, tracks finalPromise, and finalizes on <fin>", async () => {
    await withSonioxServer(async (url, sessions) => {
      const streaming = new SonioxStreaming();
      streaming.url = url;
      const partials = [];
      const finals = [];
      streaming.onPartialTranscript = (text) => partials.push(text);
      streaming.onFinalTranscript = (text) => finals.push(text);

      streaming.beginConnecting();
      assert.equal(streaming.sendAudio(Buffer.alloc(3200)), true); // before the socket exists
      await streaming.connect({ apiKey: "test-key", languageHints: ["vi", "en"], terms: ["Orca"] });
      assert.equal(streaming.failure, null);
      assert.equal(streaming.finalPromise, null);
      streaming.sendAudio(Buffer.alloc(3200));

      const finalizePromise = streaming.finalize();
      assert.equal(streaming.finalPromise, finalizePromise);
      const { text } = await finalizePromise;
      assert.equal(text, "Xin chào Orca.");
      assert.ok(partials.includes("Xin"));
      assert.equal(finals.at(-1), "Xin chào Orca.");

      const result = await streaming.disconnect();
      assert.deepEqual(result, {
        text: "Xin chào Orca.",
        model: "stt-rt-v6",
        audioBytesSent: 6400,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      const [session] = sessions;
      assert.equal(session.auth, "Bearer test-key");
      assert.equal(session.config.api_key, undefined);
      assert.deepEqual(session.config.language_hints, ["vi", "en"]);
      assert.deepEqual(session.config.context, { terms: ["Orca"] });
      assert.equal(session.config.translation, undefined);
      assert.equal(session.audioBytes, 6400);
      assert.equal(session.ended, true);
    });
  });

  it("closes without finalizing when the session is dropped", async () => {
    await withSonioxServer(async (url) => {
      const streaming = new SonioxStreaming();
      streaming.url = url;
      await streaming.connect({ apiKey: "test-key" });
      streaming.sendAudio(Buffer.alloc(3200));
      const result = await streaming.disconnect({ commit: false });
      assert.equal(result.text, "");
      assert.equal(streaming.isConnected, false);
      await assert.rejects(streaming.finalize(), /not connected/);
    });
  });

  it("classifies JSON error frames via providerHttpError without leaking raw provider text", async () => {
    for (const [errorCode, expectedCode, expectedTarget] of [
      [401, PROVIDER_ERROR_CODES.AUTH_FAILED, "speechToText"],
      [402, PROVIDER_ERROR_CODES.QUOTA_EXHAUSTED, "speechToText"],
      [429, PROVIDER_ERROR_CODES.RATE_LIMITED, undefined],
      [503, PROVIDER_ERROR_CODES.UNAVAILABLE, undefined],
    ]) {
      const rawBody = `raw internal secret Bearer super-secret-token ${errorCode}`;
      await withSonioxServer(
        async (url) => {
          const streaming = new SonioxStreaming();
          streaming.url = url;
          const errors = [];
          streaming.onError = (err) => errors.push(err);
          await streaming.connect({ apiKey: "test-key" });
          streaming.sendAudio(Buffer.alloc(3200));

          await assert.rejects(
            streaming.finalize(),
            (err) =>
              err.code === expectedCode &&
              err.surface === "transcription" &&
              err.settingsTarget === expectedTarget &&
              !err.message.includes("raw internal secret") &&
              !err.message.includes("super-secret-token") &&
              err.technicalDetails?.underlyingError?.includes("Bearer [redacted]")
          );
          assert.equal(streaming.failure?.code, expectedCode);
          assert.equal(streaming.isConnected, false);
          assert.equal(errors.length, 1);
          assert.equal(errors[0], streaming.failure);
          // Subsequent finalize also rejects with the recorded failure.
          await assert.rejects(streaming.finalize(), (err) => err === streaming.failure);
        },
        {
          onMessage(socket, data, isBinary, session) {
            if (isBinary) return false;
            const message = JSON.parse(data.toString());
            if (!session.config) {
              session.config = message;
              return true;
            }
            if (message.type === "finalize") {
              socket.send(JSON.stringify({ error_code: errorCode, error_message: rawBody }));
              return true;
            }
            return false;
          },
        }
      );
    }
  });

  it("classifies HTTP handshake unexpected-response errors (401/402/429)", async () => {
    for (const [status, expectedCode, expectedTarget] of [
      [401, PROVIDER_ERROR_CODES.AUTH_FAILED, "speechToText"],
      [402, PROVIDER_ERROR_CODES.QUOTA_EXHAUSTED, "speechToText"],
      [429, PROVIDER_ERROR_CODES.RATE_LIMITED, undefined],
    ]) {
      const body = JSON.stringify({ error: `raw handshake refusal Bearer secret-${status}` });
      await withRejectingHttpServer(
        status,
        body,
        { "x-request-id": `req-${status}` },
        async (url) => {
          const streaming = new SonioxStreaming();
          streaming.url = url;
          const errors = [];
          streaming.onError = (err) => errors.push(err);

          await assert.rejects(
            streaming.connect({ apiKey: "test-key" }),
            (err) =>
              err.code === expectedCode &&
              err.status === status &&
              err.surface === "transcription" &&
              err.settingsTarget === expectedTarget &&
              err.technicalDetails?.requestId === `req-${status}` &&
              !err.message.includes("raw handshake refusal") &&
              err.technicalDetails?.underlyingError?.includes("Bearer [redacted]")
          );
          assert.equal(streaming.failure?.code, expectedCode);
          assert.equal(streaming.isConnected, false);
          assert.equal(streaming.ws, null);
          assert.equal(errors.length, 0);
        }
      );
    }
  });

  it("cancels cleanly while CONNECTING without leaking timers or emitting a close error", async () => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      // Hold TCP open without completing the WebSocket upgrade handshake.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const streaming = new SonioxStreaming();
      streaming.url = `ws://127.0.0.1:${server.address().port}`;
      const errors = [];
      let closedCount = 0;
      streaming.onError = (err) => errors.push(err);
      streaming.onClose = () => {
        closedCount += 1;
      };

      const connectPromise = streaming.connect({ apiKey: "test-key" });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const result = await streaming.disconnect({ commit: false });
      assert.equal(result.text, "");
      await assert.rejects(
        connectPromise,
        (err) => err.code === "TRANSCRIPTION_CANCELLED" && !/closed before ready/i.test(err.message)
      );
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(errors.length, 0);
      assert.equal(closedCount, 1);
      assert.equal(streaming.isConnected, false);
      assert.equal(streaming.ws, null);
      assert.equal(streaming.failure, null);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
