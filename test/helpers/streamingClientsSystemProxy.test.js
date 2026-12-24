const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { once } = require("node:events");

// The production resolver, answered by a proxy that records each CONNECT and never
// replies, so no client reaches its provider.
let proxyList;
const lookups = [];
const electronPath = require.resolve("electron");
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    session: {
      defaultSession: {
        resolveProxy: async (url) => {
          lookups.push(url);
          return proxyList;
        },
      },
    },
  },
};

const AssemblyAiStreaming = require("../../src/helpers/assemblyAiStreaming");
const CortiStreaming = require("../../src/helpers/cortiStreaming");
const DeepgramStreaming = require("../../src/helpers/deepgramStreaming");
const ElevenLabsStreaming = require("../../src/helpers/elevenLabsStreaming");
const { GeminiLiveStreaming } = require("../../src/helpers/geminiLiveStreaming");
const { HostedSttStreaming } = require("../../src/helpers/hostedSttStreaming");
const OpenAIRealtimeStreaming = require("../../src/helpers/openaiRealtimeStreaming");
const { SarvamRealtimeStreaming } = require("../../src/helpers/sarvamRealtimeStreaming");
const { ZoomScribeStreaming } = require("../../src/helpers/zoomScribeStreaming");

const cortiOptions = { token: "secret", environment: "eu", tenant: "acme" };
const clients = [
  ["AssemblyAI", AssemblyAiStreaming, "connect", { token: "secret" }],
  ["AssemblyAI", AssemblyAiStreaming, "warmup", { token: "secret" }],
  ["Corti", CortiStreaming, "connect", cortiOptions],
  ["Corti", CortiStreaming, "warmup", cortiOptions],
  ["Deepgram", DeepgramStreaming, "connect", { token: "secret" }],
  ["Deepgram", DeepgramStreaming, "warmup", { token: "secret" }],
  ["ElevenLabs", ElevenLabsStreaming, "connect", { apiKey: "secret" }],
  ["Gemini", GeminiLiveStreaming, "connect", { token: "secret", mode: "byok" }],
  [
    "Hosted STT",
    HostedSttStreaming,
    "connect",
    { baseUrl: "https://stt.example.com", apiKey: "secret" },
  ],
  ["OpenAI", OpenAIRealtimeStreaming, "connect", { apiKey: "secret" }],
  ["Sarvam", SarvamRealtimeStreaming, "connect", { apiKey: "secret", model: "saaras:v4" }],
  ["Zoom Scribe", ZoomScribeStreaming, "connect", { apiKey: "secret" }],
];

for (const [name, Client, method, options] of clients) {
  test(`${name} ${method} follows the system proxy`, async (t) => {
    const proxy = net.createServer().listen(0, "127.0.0.1");
    await once(proxy, "listening");
    proxyList = `PROXY 127.0.0.1:${proxy.address().port}`;
    lookups.length = 0;

    const client = new Client();
    client[method](options).catch(() => {});
    const [socket] = await once(proxy, "connection", { signal: AbortSignal.timeout(3000) });
    socket.on("error", () => {});
    t.after(() => {
      socket.destroy();
      proxy.close();
    });
    const [request] = await once(socket, "data");
    const { host } = new URL(lookups[0]);
    assert.match(request.toString(), new RegExp(`^CONNECT ${host}:443 HTTP/1.1`));
    assert.doesNotMatch(lookups[0], /secret|\?/);

    const socketClosed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
    (client.cleanupAll ?? client.cleanup ?? client.close).call(client);
    client.cleanupWarmConnection?.();
    await socketClosed;
  });
}
