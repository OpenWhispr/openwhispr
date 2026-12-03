// The meeting start retries only failures a fresh connection can get past. These
// drive each provider's real client into the failures its startup can meet, and
// check the error it reports is the kind the retry recognizes.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { EventEmitter, once } = require("node:events");
const { WebSocketServer } = require("ws");
const DeepgramStreaming = require("../../src/helpers/deepgramStreaming");
const AssemblyAiStreaming = require("../../src/helpers/assemblyAiStreaming");
const CortiStreaming = require("../../src/helpers/cortiStreaming");
const { SarvamMeetingStreaming } = require("../../src/helpers/sarvamRealtimeStreaming");
const { isTransientMeetingConnectionError } = require("../../src/helpers/meetingConnectionStartup");

const SOCKET_CLIENTS = [
  ["Deepgram", DeepgramStreaming, 30_000, { token: "token" }],
  ["AssemblyAI", AssemblyAiStreaming, 30_000, { token: "token" }],
  ["Corti", CortiStreaming, 30_000, { token: "token", environment: "eu", tenant: "base" }],
];

const releaseClient = (t, streaming) =>
  t.after(() => (streaming.cleanupAll ? streaming.cleanupAll() : streaming.cleanup?.()));

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

// Accepts the TCP connection and never answers the upgrade.
async function silentServer(t) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return `ws://127.0.0.1:${server.address().port}`;
}

// ws leaves a server's sockets open on close, and a client still waiting out
// its closing handshake when the next test mocks timers would keep its real
// 30-second timer alive. Both ends finish closing before the test ends.
const closeServer = async (server) => {
  await Promise.all(
    [...server.clients].map((client) => {
      const closed = once(client, "close");
      client.terminate();
      return closed;
    })
  );
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
};

// Completes the upgrade, then drops the connection without a close frame.
async function droppingServer(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => setImmediate(() => socket._socket.destroy()));
  t.after(() => closeServer(server));
  return `ws://127.0.0.1:${server.address().port}`;
}

for (const [name, Client, timeoutMs, connectOptions] of SOCKET_CLIENTS) {
  test(`${name}: a handshake that never answers times out as a transport failure`, async (t) => {
    const url = await silentServer(t);
    const streaming = new Client();
    releaseClient(t, streaming);
    streaming.buildWebSocketUrl = () => url;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const failed = streaming.connect(connectOptions).catch((error) => error);
    await settle();
    t.mock.timers.tick(timeoutMs);
    const error = await failed;
    assert.equal(error.networkCode, "ETIMEDOUT");
    assert.equal(error.code, undefined, "dictation's provider-error copy is unchanged");
    assert.equal(isTransientMeetingConnectionError(error), true);
  });
}

for (const [name, Client, , connectOptions] of SOCKET_CLIENTS.filter(
  ([provider]) => provider !== "Deepgram"
)) {
  // Deepgram is ready as soon as the socket opens, so its drop comes after ready.
  test(`${name}: a connection dropped before ready is a transport failure`, async (t) => {
    const url = await droppingServer(t);
    const streaming = new Client();
    releaseClient(t, streaming);
    streaming.buildWebSocketUrl = () => url;
    const error = await streaming.connect(connectOptions).catch((rejection) => rejection);
    assert.match(error.message, /closed before ready \(code: 1006\)/);
    assert.equal(error.networkCode, "ECONNRESET");
    assert.equal(isTransientMeetingConnectionError(error), true);
  });
}

for (const [status, transient] of [
  [503, true],
  [401, false],
]) {
  test(`an upgrade refused with ${status} is ${transient ? "" : "not "}retried`, async (t) => {
    const server = http.createServer();
    server.on("upgrade", (_request, socket) =>
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\n\r\n`)
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const streaming = new AssemblyAiStreaming();
    releaseClient(t, streaming);
    streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
    const error = await streaming.connect({ token: "token" }).catch((rejection) => rejection);
    assert.equal(error.message, `Unexpected server response: ${status}`);
    assert.equal(isTransientMeetingConnectionError(error), transient);
  });
}

test("a close the provider sends on purpose before ready is not retried", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => socket.close(1008, "Unauthorized"));
  t.after(() => closeServer(server));
  const streaming = new AssemblyAiStreaming();
  releaseClient(t, streaming);
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
  const error = await streaming.connect({ token: "token" }).catch((rejection) => rejection);
  assert.equal(error.networkCode, undefined);
  assert.equal(isTransientMeetingConnectionError(error), false);
});

class SilentSarvamSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 0;
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  terminate() {
    this.readyState = 3;
  }
}

test("Sarvam: a session that never begins times out as a transport failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = new SarvamMeetingStreaming(SilentSarvamSocket);
  const failed = stream
    .connect({ apiKey: "key", model: "saaras:v3", streamLabel: "mic" })
    .catch((error) => error);
  await settle();
  t.mock.timers.tick(10_000);
  const error = await failed;
  assert.equal(error.networkCode, "ETIMEDOUT");
  assert.equal(isTransientMeetingConnectionError(error), true);
});

test("Sarvam: a socket that drops before the session begins is a transport failure", async () => {
  let socket;
  class DroppingSocket extends SilentSarvamSocket {
    constructor() {
      super();
      socket = this;
    }
  }
  const stream = new SarvamMeetingStreaming(DroppingSocket);
  const failed = stream
    .connect({ apiKey: "key", model: "saaras:v3", streamLabel: "mic" })
    .catch((error) => error);
  await settle();
  socket.emit("close", 1006, Buffer.from(""));
  const error = await failed;
  assert.equal(error.networkCode, "ECONNRESET");
  assert.equal(isTransientMeetingConnectionError(error), true);
});
