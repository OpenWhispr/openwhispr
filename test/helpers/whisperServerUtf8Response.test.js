const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const WhisperServerManager = require("../../src/helpers/whisperServer");

// whisper-server writes non-ASCII text as raw UTF-8, and a long transcript
// arrives over several socket reads. Send the body in two writes, cut inside a
// multi-byte character, so the client sees the split deterministically.
function startSplittingServer(text) {
  const payload = Buffer.from(JSON.stringify({ text }), "utf8");
  const firstMultiByte = payload.findIndex((byte) => byte >= 0x80);
  const cut = firstMultiByte + 1;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write(payload.subarray(0, cut));
      setTimeout(() => res.end(payload.subarray(cut)), 20);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function createManager(port) {
  const manager = new WhisperServerManager();
  manager.ready = true;
  manager.hostname = "127.0.0.1";
  manager.port = port;
  manager.canConvert = true;
  manager.process = {};
  manager.modelPath = "/tmp/model.bin";
  manager._convertToWav = async (buffer) => buffer;
  return manager;
}

for (const text of ["Привет, это тестовая диктовка", "这是一个测试", "日本語のテスト 🎙️"]) {
  test(`keeps a multi-byte character split across response reads intact: ${text}`, async (t) => {
    const { server, port } = await startSplittingServer(text);
    t.after(() => server.close());

    const result = await createManager(port).transcribe(Buffer.from("audio"), { language: "auto" });

    assert.equal(result.text, text);
    assert.ok(!result.text.includes("\uFFFD"), "expected no U+FFFD replacement characters");
  });
}
