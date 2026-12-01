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

const { once } = require("node:events");
const { WebSocketServer } = require("ws");
const SonioxStreaming = require("../../src/helpers/sonioxStreaming");
const { sonioxLanguageHints, buildConfigMessage } = SonioxStreaming;

describe("Vietnamese text", () => {
  it("never cuts a word that ends in a filler after a diacritic letter", () => {
    assert.equal(removeFillers("Đum đum, chạy đi"), "Đum đum, chạy đi");
    assert.equal(removeFillers("Ừm, mình nói uh tiếng Việt"), "Ừm, mình nói tiếng Việt");
  });
});

describe("sonioxLanguageHints", () => {
  it("parses the hint list and puts an explicit dictation language first", () => {
    assert.deepEqual(sonioxLanguageHints("auto", "vi, en"), ["vi", "en"]);
    assert.deepEqual(sonioxLanguageHints(undefined, "vi,en"), ["vi", "en"]);
    assert.deepEqual(sonioxLanguageHints("en-US", "vi en"), ["en", "vi"]);
    assert.deepEqual(sonioxLanguageHints("vi", ""), ["vi"]);
    assert.deepEqual(sonioxLanguageHints("auto", "Vietnamese, x"), []);
  });
});

describe("buildConfigMessage", () => {
  it("identifies languages, never translates, and carries the key nowhere", () => {
    const config = buildConfigMessage({ languageHints: ["vi", "en"], terms: ["Orca"] });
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
async function withSonioxServer(run) {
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

describe("SonioxStreaming session", () => {
  it("sends the key as a header, buffers a cold start, and finalizes on <fin>", async () => {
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
      streaming.sendAudio(Buffer.alloc(3200));

      const { text } = await streaming.finalize();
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
});
