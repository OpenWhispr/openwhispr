const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const WhisperServerManager = require("../../src/helpers/whisperServer");
const { pcm16Mono16kWav } = require("./harness/wavFixtures");

function sliceAt(buffer, cuts) {
  assert.ok(cuts.length > 0, "expected at least one cut offset");
  const chunks = [];
  let prev = 0;
  for (const cut of cuts) {
    assert.ok(cut > prev && cut < buffer.length, `invalid cut offset ${cut}`);
    chunks.push(buffer.subarray(prev, cut));
    prev = cut;
  }
  chunks.push(buffer.subarray(prev));
  return chunks;
}

function splitInsideChar(payload, char, byteOffsets = [1]) {
  const charBytes = Buffer.from(char, "utf8");
  assert.ok(charBytes.length > 1, `expected multi-byte character, got ${JSON.stringify(char)}`);
  const start = payload.indexOf(charBytes);
  assert.ok(start >= 0, `expected payload to contain ${JSON.stringify(char)}`);
  return sliceAt(
    payload,
    byteOffsets.map((offset) => {
      assert.ok(offset > 0 && offset < charBytes.length, `invalid byte offset ${offset}`);
      return start + offset;
    })
  );
}

// whisper-server writes non-ASCII text as raw UTF-8, and a long transcript
// arrives over several socket reads. Flush each chunk on separate turns so the
// client receives the split reliably, and clean up timers/sockets on teardown.
function startChunkedServer(chunks, statusCode = 200) {
  const timers = new Set();

  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.socket?.setNoDelay(true);
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.flushHeaders();

      let index = 0;
      let activeTimer = null;
      const clearActiveTimer = () => {
        if (!activeTimer) return;
        clearTimeout(activeTimer);
        timers.delete(activeTimer);
        activeTimer = null;
      };

      const writeNext = () => {
        if (res.destroyed || res.writableEnded) return;
        const chunk = chunks[index++];
        if (index >= chunks.length) {
          res.end(chunk);
          return;
        }
        res.write(chunk, () => {
          if (res.destroyed || res.writableEnded) return;
          activeTimer = setTimeout(() => {
            timers.delete(activeTimer);
            activeTimer = null;
            writeNext();
          }, 10);
          activeTimer.unref();
          timers.add(activeTimer);
        });
      };

      res.on("close", clearActiveTimer);
      writeNext();
    });
  });

  const clearAllTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  server.on("close", clearAllTimers);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve({
        port: server.address().port,
        close: async () => {
          clearAllTimers();
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

function createManager(port) {
  const manager = new WhisperServerManager();
  manager.ready = true;
  manager.hostname = "127.0.0.1";
  manager.port = port;
  manager.process = {};
  manager.modelPath = "/tmp/model.bin";
  return manager;
}

const splitCases = [
  {
    name: "keeps 2-byte Cyrillic split across response reads intact",
    text: "Привет, это тестовая диктовка",
    char: "П",
    offsets: [1],
  },
  {
    name: "keeps 3-byte Chinese (1+2) split across response reads intact",
    text: "这是一个测试",
    char: "这",
    offsets: [1],
  },
  {
    name: "keeps 3-byte Japanese (2+1) split across response reads intact",
    text: "日本語のテスト",
    char: "日",
    offsets: [2],
  },
  {
    name: "keeps 4-byte emoji split across 4 response reads intact",
    text: "日本語のテスト 🎙️",
    char: "🎙",
    offsets: [1, 2, 3],
  },
];

for (const { name, text, char, offsets } of splitCases) {
  test(name, async (t) => {
    const payload = Buffer.from(JSON.stringify({ text }), "utf8");
    const { port, close } = await startChunkedServer(splitInsideChar(payload, char, offsets));
    t.after(close);

    const result = await createManager(port).transcribe(pcm16Mono16kWav(), { language: "auto" });

    assert.equal(result.text, text);
  });
}

test("keeps split UTF-8 intact in non-200 error responses", async (t) => {
  const errorText = "Ошибка декодирования 🎙️";
  const payload = Buffer.from(JSON.stringify({ error: errorText }), "utf8");
  const { port, close } = await startChunkedServer(splitInsideChar(payload, "🎙", [2]), 500);
  t.after(close);

  await assert.rejects(
    () => createManager(port).transcribe(pcm16Mono16kWav(), { language: "auto" }),
    (err) => {
      assert.match(err.message, /whisper-server returned status 500:/);
      assert.ok(err.message.includes(errorText), `expected intact UTF-8 error, got ${err.message}`);
      return true;
    }
  );
});
