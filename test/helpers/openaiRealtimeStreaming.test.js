const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const WS = require("ws");

const load = () => import("../../src/helpers/openaiRealtimeStreaming.js");

function makeFakeSocket(readyState) {
  const socket = new EventEmitter();
  socket.readyState = readyState;
  socket.sent = [];
  socket.send = (data) => socket.sent.push(data);
  socket.ping = () => {};
  socket.terminate = () => {
    socket.readyState = WS.CLOSED;
    socket.emit("close", 1006, Buffer.from(""));
  };
  socket.close = () => {
    socket.readyState = WS.CLOSED;
  };
  return socket;
}

function emitCommit(socket, itemId = "item_1", previousItemId) {
  socket.emit(
    "message",
    JSON.stringify({
      type: "input_audio_buffer.committed",
      item_id: itemId,
      previous_item_id: previousItemId,
    })
  );
}

async function connectPreconfigured(streaming, socket) {
  const connected = streaming.connect({
    apiKey: "key",
    preconfigured: true,
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  await connected;
}

const sentEvents = (socket, type) =>
  socket.sent.map((raw) => JSON.parse(raw)).filter((e) => e.type === type);

test("a silent handshake times out with a retryable transport code", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const pending = new Streaming().connect({
    apiKey: "test",
    createSocket: async () => socket,
    connectTimeoutMs: 10,
  });
  const error = await pending.catch((rejection) => rejection);
  assert.equal(error.networkCode, "ETIMEDOUT");
  // `code` stays unset, so dictation's provider-error copy is unchanged.
  assert.equal(error.code, undefined);
  assert.equal(socket.readyState, WS.CLOSED);
});

test("a connection that drops before ready is marked as a transport failure", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const pending = new Streaming().connect({ apiKey: "test", createSocket: async () => socket });
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("close", 1006, Buffer.from(""));
  await assert.rejects(pending, { networkCode: "ECONNRESET" });
});

for (const [message, expected] of [
  // The enterprise transport ends a dial that outlasts its connect timeout this way.
  ["WebSocket was closed before the connection was established", { networkCode: "ECONNRESET" }],
  ["Opening handshake has timed out", { networkCode: "ETIMEDOUT" }],
  ["Unexpected server response: 503", { networkCode: "UPSTREAM_UNAVAILABLE" }],
  ["Unexpected server response: 401", { code: "MANAGED_AUTH_REJECTED", transient: false }],
]) {
  test(`an enterprise session's hidden handshake failure keeps its kind: ${message}`, async () => {
    const Streaming = (await load()).default;
    const { isTransientMeetingConnectionError } =
      await import("../../src/helpers/meetingConnectionStartup.js");
    const socket = makeFakeSocket(WS.CONNECTING);
    const pending = new Streaming().connect({
      mode: "enterprise",
      createSocket: async () => socket,
    });
    await new Promise((resolve) => setImmediate(resolve));
    socket.emit("error", new Error(message));
    const error = await pending.catch((rejection) => rejection);
    assert.notEqual(error.message, message, "the enterprise message stays hidden");
    if (expected.networkCode) assert.equal(error.networkCode, expected.networkCode);
    if (expected.code) assert.equal(error.code, expected.code);
    assert.equal(isTransientMeetingConnectionError(error), expected.transient ?? true);
  });
}

test("a preconfigured session's refusal before ready is reported immediately", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const pending = new Streaming().connect({
    apiKey: "test",
    preconfigured: true,
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("message", JSON.stringify({ type: "error", error: { message: "Invalid model" } }));
  await assert.rejects(pending, (error) => {
    assert.equal(error.message, "Invalid model");
    assert.equal(error.networkCode, undefined);
    return true;
  });
  assert.equal(socket.readyState, WS.CLOSED);
});

test("an OpenAI-compatible server that refuses one session field can still become ready without firing onError", async (t) => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const streaming = new Streaming();
  t.after(() => streaming.cleanup());
  const errors = [];
  streaming.onError = (error) => errors.push(error.message);
  const pending = streaming.connect({ apiKey: "test", createSocket: async () => socket });
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  socket.emit(
    "message",
    JSON.stringify({ type: "error", error: { message: "Unknown parameter: noise_reduction" } })
  );
  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await pending;
  assert.equal(streaming.isConnected, true);
  assert.deepEqual(
    errors,
    [],
    "pre-ready server error must not fire onError and auto-stop dictation"
  );
});

test("enterprise socket setup failures preserve transient classification through redaction", async () => {
  const Streaming = (await load()).default;
  const { isTransientMeetingConnectionError } =
    await import("../../src/helpers/meetingConnectionStartup.js");
  for (const raw of [
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    }),
    Object.assign(new Error("Enterprise proxy connection failed"), {
      code: "PROXY_FAILED",
      cause: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    }),
    new DOMException("signal timed out", "TimeoutError"),
    new Error("net::ERR_CONNECTION_RESET"),
    Object.assign(new Error("Upstream bad gateway"), { status: 503 }),
  ]) {
    const error = await new Streaming()
      .connect({
        mode: "enterprise",
        createSocket: async () => {
          throw raw;
        },
      })
      .catch((rejection) => rejection);
    assert.notEqual(error.message, raw.message, "enterprise error message stays redacted");
    assert.equal(isTransientMeetingConnectionError(error), true, raw.message);
  }
});

test("createSocketWithTimeout tags socket setup timeouts as transient ETIMEDOUT", async () => {
  const Streaming = (await load()).default;
  let aborted = false;
  const error = await new Streaming()
    .connect({
      apiKey: "test",
      connectTimeoutMs: 10,
      createSocket: (signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    })
    .catch((rejection) => rejection);
  assert.equal(aborted, true);
  assert.equal(error.networkCode, "ETIMEDOUT");
  assert.equal(error.code, undefined);
});

test("a socket let go of during its handshake ignores late messages too", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const streaming = new Streaming();
  const reported = [];
  streaming.onError = (error) => reported.push(error.message);
  const pending = streaming.connect({ apiKey: "test", createSocket: async () => socket });
  await new Promise((resolve) => setImmediate(resolve));
  await streaming.disconnect({ commit: false });
  await assert.rejects(pending, { message: "Realtime connection cancelled" });
  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  socket.emit("message", JSON.stringify({ type: "error", error: { message: "late error" } }));
  assert.equal(streaming.isConnected, false);
  assert.deepEqual(reported, []);
});

test("a refused session configuration that never becomes ready reports the refusal", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.OPEN);
  const pending = new Streaming().connect({
    apiKey: "test",
    createSocket: async () => socket,
    connectTimeoutMs: 20,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  socket.emit("message", JSON.stringify({ type: "error", error: { message: "Invalid model" } }));
  await assert.rejects(pending, (error) => {
    assert.equal(error.message, "Invalid model");
    // Not a timeout, so the meeting start surfaces it instead of retrying.
    assert.equal(error.networkCode, undefined);
    return true;
  });
});

test("a socket let go of during its handshake reports nothing afterwards", async () => {
  const Streaming = (await load()).default;
  const socket = makeFakeSocket(WS.CONNECTING);
  const streaming = new Streaming();
  const reported = [];
  streaming.onError = (error) => reported.push(error.message);
  streaming.onConnectionLost = (error) => reported.push(error.message);
  const pending = streaming.connect({ apiKey: "test", createSocket: async () => socket });
  await new Promise((resolve) => setImmediate(resolve));
  await streaming.disconnect({ commit: false });
  await assert.rejects(pending, { message: "Realtime connection cancelled" });
  // ws reports a socket closed mid-handshake on the next tick.
  socket.emit("error", new Error("WebSocket was closed before the connection was established"));
  socket.emit("close", 1006, Buffer.from(""));
  assert.deepEqual(reported, []);
});

async function connectByok(streaming, socket, options) {
  const connected = streaming.connect({
    apiKey: "sk-test",
    createSocket: async () => socket,
    ...options,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await connected;
}

function captureLogs(t) {
  const debugLogger = require("../../src/helpers/debugLogger");
  const entries = [];
  for (const level of ["debug", "warn", "error"]) {
    const original = debugLogger[level];
    debugLogger[level] = (message, meta) => entries.push({ level, message, meta });
    t.after(() => {
      debugLogger[level] = original;
    });
  }
  return entries;
}

test("managed realtime diagnostics are private while personal diagnostics remain available", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const entries = captureLogs(t);
  const marker = "injected-sensitive-realtime-diagnostic";
  for (const mode of ["enterprise", "byok"]) {
    entries.length = 0;
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    const errors = [];
    const expired = [];
    streaming.onError = (error) => errors.push(error.message);
    streaming.onConnectionLost = (error) => errors.push(error.message);
    streaming.onSessionExpired = (event) => expired.push(event);
    await connectByok(streaming, socket, { mode });
    socket.emit(
      "message",
      JSON.stringify({ type: "error", error: { code: marker, message: marker } })
    );
    socket.emit(
      "message",
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.failed",
        error: { message: marker },
      })
    );
    socket.emit("message", marker);
    socket.emit(
      "message",
      JSON.stringify({ type: "error", error: { code: "session_expired", message: marker } })
    );
    assert.deepEqual(expired, [{ proactive: false }]);
    socket.emit("error", new Error(marker));
    socket.emit("close", 1000, Buffer.from(marker));
    assert.equal(errors.length, 2);
    assert.equal(JSON.stringify({ entries, errors }).includes(marker), mode === "byok");
    if (mode === "enterprise") assert.ok(errors.every((message) => !message.includes(marker)));
    await streaming.disconnect();
  }
});

test(
  "managed empty commits still settle stop without exposing the provider message",
  { timeout: 1000 },
  async (t) => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const entries = captureLogs(t);
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { mode: "enterprise" });
    streaming.sendAudio(Buffer.from([1, 2]));
    const errors = [];
    streaming.onError = (error) => errors.push(error);
    const send = socket.send;
    socket.send = (data) => {
      send(data);
      if (JSON.parse(data).type === "input_audio_buffer.commit")
        socket.emit(
          "message",
          JSON.stringify({
            type: "error",
            error: {
              code: "input_audio_buffer_commit_empty",
              message: "sensitive-empty-commit-diagnostic",
            },
          })
        );
    };
    await streaming.disconnect();
    assert.deepEqual(errors, []);
    assert.equal(JSON.stringify(entries).includes("sensitive-empty-commit-diagnostic"), false);
  }
);

test("managed socket setup redacts raw failures and retains keyed application refusals", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  for (const keyed of [false, true]) {
    const streaming = new OpenAIRealtimeStreaming();
    const failure = Object.assign(
      new Error(keyed ? "Configuration changed" : "sensitive-setup-diagnostic"),
      keyed ? { code: "MANAGED_CONFIG_CHANGED", messageKey: "common.managedConfigUnavailable" } : {}
    );
    await assert.rejects(
      streaming.connect({
        mode: "enterprise",
        createSocket: async () => {
          throw failure;
        },
      }),
      (error) => {
        if (keyed) assert.equal(error, failure);
        else assert.equal(error.message.includes("sensitive-setup-diagnostic"), false);
        return true;
      }
    );
  }
});

test("managed handshake authentication failures retain the safe setup classification", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const { safeCheckCode } = require("../../src/helpers/enterpriseAudioSetup");
  for (const status of [401, 403]) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    const pending = streaming.connect({ mode: "enterprise", createSocket: async () => socket });
    await new Promise(setImmediate);
    socket.emit("error", new Error(`Unexpected server response: ${status}`));
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, "MANAGED_AUTH_REJECTED");
      assert.equal(safeCheckCode(error), "AUTH_REJECTED");
      return true;
    });
  }
});

test("sendAudio buffers frames arriving before the socket exists (token-fetch window)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();

  streaming.beginConnecting();
  assert.equal(streaming.ws, null, "socket not created yet, mirrors the token-fetch window");

  const sent = streaming.sendAudio(Buffer.from([1, 2, 3, 4]));

  assert.equal(sent, false);
  assert.equal(streaming.coldStartBuffer.length, 1);
  assert.equal(streaming.coldStartBufferSize, 4);
});

test("sendAudio drops frames when no connection attempt is in flight (idle/dead instance)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();

  const sent = streaming.sendAudio(Buffer.from([1, 2, 3, 4]));

  assert.equal(sent, false);
  assert.equal(
    streaming.coldStartBuffer.length,
    0,
    "must not buffer forever with no connect in flight"
  );
});

test("sendAudio stops buffering once COLD_START_BUFFER_MAX is reached", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.beginConnecting();

  const chunk = Buffer.alloc(50000, 1);
  streaming.sendAudio(chunk); // size 0 -> 50000
  streaming.sendAudio(chunk); // size 50000 -> 100000
  streaming.sendAudio(chunk); // size 100000 -> 150000 (still under cap when checked)
  streaming.sendAudio(chunk); // size 150000, over the 144000 cap: dropped

  assert.equal(
    streaming.coldStartBuffer.length,
    3,
    "4th chunk must be dropped once the cap is exceeded"
  );
  assert.equal(streaming.coldStartBufferSize, 150000);
});

test("sendAudio flushes buffered audio in order once the socket opens, then sends the live chunk", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.beginConnecting();

  streaming.sendAudio(Buffer.from("first"));
  streaming.sendAudio(Buffer.from("second"));

  streaming.ws = makeFakeSocket(WS.OPEN);
  const sent = streaming.sendAudio(Buffer.from("third"));

  assert.equal(sent, true);
  assert.equal(streaming.ws.sent.length, 3);
  const payloads = streaming.ws.sent.map((raw) => JSON.parse(raw).audio);
  assert.deepEqual(payloads, [
    Buffer.from("first").toString("base64"),
    Buffer.from("second").toString("base64"),
    Buffer.from("third").toString("base64"),
  ]);
  assert.equal(streaming.coldStartBuffer.length, 0, "buffer must be cleared after flush");
});

test("connect() preserves audio buffered during beginConnecting() instead of wiping it", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();

  streaming.beginConnecting();
  streaming.sendAudio(Buffer.from("pre-token-fetch audio"));
  assert.equal(streaming.coldStartBuffer.length, 1);

  const socket = makeFakeSocket(WS.CONNECTING);
  const connected = streaming.connect({
    apiKey: "key",
    preconfigured: true,
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streaming.coldStartBuffer.length, 1, "buffer must survive into connect()");

  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  await connected;

  streaming.sendAudio(Buffer.from("live"));
  const payloads = streaming.ws.sent.map((raw) => JSON.parse(raw).audio);
  assert.deepEqual(payloads, [
    Buffer.from("pre-token-fetch audio").toString("base64"),
    Buffer.from("live").toString("base64"),
  ]);
  streaming.cleanup();
});

test("sendAudio upsamples 16kHz capture to the 24kHz session rate", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.inputRate = 24000;
  streaming.captureRate = 16000;
  streaming.ws = makeFakeSocket(WS.OPEN);

  const pcm = new Int16Array([0, 100, 200, 300]);
  streaming.sendAudio(Buffer.from(pcm.buffer));

  const raw = Buffer.from(JSON.parse(streaming.ws.sent[0]).audio, "base64");
  const out = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  assert.deepEqual([...out], [0, 67, 133, 200, 267, 300]);
  assert.equal(streaming.audioBytesSent, out.length * 2);
});

test("cleanup() resets bufferingAudio so a dead instance stops buffering", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.beginConnecting();

  streaming.cleanup();

  assert.equal(streaming.bufferingAudio, false);
  const sent = streaming.sendAudio(Buffer.from([1, 2, 3]));
  assert.equal(sent, false);
  assert.equal(streaming.coldStartBuffer.length, 0);
});

test("cleanup() stops the keep-alive interval", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.ws = makeFakeSocket(WS.OPEN);
  streaming.startKeepAlive();

  assert.notEqual(streaming.keepAliveInterval, null);
  streaming.cleanup();
  assert.equal(streaming.keepAliveInterval, null);
});

test("keep-alive terminates a connection that misses a pong", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  return (async () => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.OPEN);
    let terminated = false;
    socket.terminate = () => {
      terminated = true;
      socket.readyState = WS.CLOSED;
    };
    streaming.ws = socket;

    streaming.startKeepAlive();

    t.mock.timers.tick(15000); // first tick: sends a ping, no pong arrives
    assert.equal(terminated, false);

    t.mock.timers.tick(15000); // second tick: no pong was received since the first ping
    assert.equal(terminated, true);
  })();
});

test("keep-alive stays alive when a pong is received between pings", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  return (async () => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.OPEN);
    let terminated = false;
    socket.terminate = () => {
      terminated = true;
    };
    streaming.ws = socket;

    streaming.startKeepAlive();

    t.mock.timers.tick(15000);
    socket.emit("pong");
    t.mock.timers.tick(15000);

    assert.equal(terminated, false);
  })();
});

// -- session expiry (60-minute OpenAI Realtime session limit) --

test("session_expired error fires onSessionExpired instead of onError and sets the flag", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  let expiredCalled = false;
  let errorCalled = false;
  streaming.onSessionExpired = () => {
    expiredCalled = true;
  };
  streaming.onError = () => {
    errorCalled = true;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "error",
      error: { code: "session_expired", message: "Your session hit the maximum duration." },
    })
  );

  assert.equal(expiredCalled, true);
  assert.equal(errorCalled, false);
  assert.equal(streaming._sessionExpired, true);
});

test("session_expired without an onSessionExpired handler falls through to onError (dictation path)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  let errorMessage = null;
  streaming.onError = (err) => {
    errorMessage = err.message;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "error",
      error: { code: "session_expired", message: "Your session hit the maximum duration." },
    })
  );

  assert.equal(errorMessage, "Your session hit the maximum duration.");
  assert.equal(streaming._sessionExpired, false);
});

test("non-session_expired error fires onError normally", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  let errorMsg = null;
  streaming.onError = (err) => {
    errorMsg = err.message;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "error",
      error: { code: "server_error", message: "something broke" },
    })
  );

  assert.equal(errorMsg, "something broke");
});

test("empty buffer error is not treated as session expiry", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  let expiredCalled = false;
  let errorCalled = false;
  streaming.onSessionExpired = () => {
    expiredCalled = true;
  };
  streaming.onError = () => {
    errorCalled = true;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "error",
      error: { code: "input_audio_buffer_commit_empty", message: "buffer too small" },
    })
  );

  assert.equal(expiredCalled, false);
  assert.equal(errorCalled, true);
});

test("close after session_expired does not fire onSessionEnd (reconnect owns the session)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectPreconfigured(streaming, socket);

  let sessionEndCalled = false;
  streaming.onSessionEnd = () => {
    sessionEndCalled = true;
  };
  streaming.onSessionExpired = () => {};

  socket.emit(
    "message",
    JSON.stringify({ type: "error", error: { code: "session_expired", message: "expired" } })
  );
  socket.emit("close", 1000, Buffer.from(""));

  assert.equal(sessionEndCalled, false);
});

test("connect() resets _sessionExpired left over from a previous session", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming._sessionExpired = true;

  const socket = makeFakeSocket(WS.CONNECTING);
  const connected = streaming.connect({
    apiKey: "key",
    preconfigured: true,
    createSocket: async () => socket,
  });
  assert.equal(streaming._sessionExpired, false, "flag must reset synchronously in connect()");

  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  await connected;
  streaming.cleanup();
});

// -- proactive session timer (fires before the 60-minute limit) --

test("session timer fires onSessionExpired at the pre-empt deadline while connected", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (async () => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const streaming = new OpenAIRealtimeStreaming();
    streaming.isConnected = true;
    let expiredCalls = 0;
    streaming.onSessionExpired = () => {
      expiredCalls += 1;
    };

    streaming._startSessionTimer();

    t.mock.timers.tick(55 * 60 * 1000 - 1);
    assert.equal(expiredCalls, 0);
    t.mock.timers.tick(1);
    assert.equal(expiredCalls, 1);
  })();
});

test("cleanup() clears the session timer so a stopped session never requests a reconnect", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (async () => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const streaming = new OpenAIRealtimeStreaming();
    streaming.isConnected = true;
    let expiredCalls = 0;
    streaming.onSessionExpired = () => {
      expiredCalls += 1;
    };

    streaming._startSessionTimer();
    streaming.cleanup();
    assert.equal(streaming._sessionTimer, null);

    t.mock.timers.tick(55 * 60 * 1000);
    assert.equal(expiredCalls, 0);
  })();
});

// -- reconnect flow: audio accounting across the session boundary --

test("zero audio loss during reactive reconnect (session_expired at 60min)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const CHUNK = Buffer.alloc(480);

  // Phase 1: old instance streaming normally.
  const old = new OpenAIRealtimeStreaming();
  old.isConnected = true;
  old.ws = makeFakeSocket(WS.OPEN);
  for (let i = 0; i < 100; i++) old.sendAudio(CHUNK);
  assert.equal(old.ws.sent.length, 100, "all chunks sent to old ws");
  const oldSent = old.ws.sent;

  // Phase 2: session_expired fires, server closes the old ws.
  let expiredFired = false;
  old.onSessionExpired = () => {
    expiredFired = true;
  };
  old.handleMessage(
    JSON.stringify({ type: "error", error: { code: "session_expired", message: "60 minutes" } })
  );
  assert.equal(expiredFired, true);
  old.cleanup();
  assert.equal(
    old.sendAudio(CHUNK),
    false,
    "dead instance drops audio, but the swap already happened"
  );

  // Phase 3: reconnect swaps in a fresh instance before the token fetch;
  // beginConnecting() arms the pre-connect buffer for the fetch window.
  const fresh = new OpenAIRealtimeStreaming();
  fresh.beginConnecting();
  for (let i = 0; i < 50; i++) fresh.sendAudio(CHUNK);
  assert.equal(fresh.coldStartBuffer.length, 50, "pre-connect buffer caught all chunks");
  assert.equal(fresh.coldStartBufferSize, 50 * 480);

  // Phase 4: token received, socket still connecting.
  fresh.ws = makeFakeSocket(WS.CONNECTING);
  for (let i = 0; i < 20; i++) fresh.sendAudio(CHUNK);
  assert.equal(fresh.coldStartBuffer.length, 70, "buffer holds pre-connect + connecting chunks");

  // Phase 5: socket opens, next sendAudio flushes everything.
  fresh.ws = makeFakeSocket(WS.OPEN);
  fresh.sendAudio(CHUNK);
  assert.equal(fresh.coldStartBuffer.length, 0, "buffer flushed");
  assert.equal(fresh.ws.sent.length, 71, "all buffered + live chunks sent to new ws");

  assert.equal(oldSent.length + fresh.ws.sent.length, 171, "zero chunks dropped");
});

test("zero audio loss during proactive reconnect (timer before the limit)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const CHUNK = Buffer.alloc(480);

  // Old instance still alive while the reconnect fetches a token.
  const old = new OpenAIRealtimeStreaming();
  old.isConnected = true;
  old.ws = makeFakeSocket(WS.OPEN);
  for (let i = 0; i < 100; i++) old.sendAudio(CHUNK);

  // Audio dispatched between the timer firing and the instance swap still
  // reaches the old, healthy connection.
  for (let i = 0; i < 10; i++) old.sendAudio(CHUNK);
  assert.equal(old.ws.sent.length, 110, "audio still flows to old instance during token fetch");

  // References swapped; new instance buffers until its socket opens.
  const fresh = new OpenAIRealtimeStreaming();
  fresh.beginConnecting();
  for (let i = 0; i < 30; i++) fresh.sendAudio(CHUNK);
  assert.equal(fresh.coldStartBuffer.length, 30);

  fresh.ws = makeFakeSocket(WS.OPEN);
  fresh.sendAudio(CHUNK);
  assert.equal(fresh.ws.sent.length, 31, "30 flushed + 1 live");
  assert.equal(fresh.coldStartBuffer.length, 0);

  assert.equal(old.ws.sent.length + fresh.ws.sent.length, 141, "zero chunks dropped");
});

test("concurrent session_expired from mic and system streams only reconnects once", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;

  // Mirrors the meetingReconnecting guard in ipcHandlers.
  let reconnectCalls = 0;
  let reconnecting = false;
  const guardedReconnect = () => {
    if (reconnecting) return;
    reconnecting = true;
    reconnectCalls++;
  };

  const mic = new OpenAIRealtimeStreaming();
  const system = new OpenAIRealtimeStreaming();
  mic.onSessionExpired = guardedReconnect;
  system.onSessionExpired = guardedReconnect;

  const expiredEvent = JSON.stringify({
    type: "error",
    error: { code: "session_expired", message: "expired" },
  });
  mic.handleMessage(expiredEvent);
  system.handleMessage(expiredEvent);

  assert.equal(reconnectCalls, 1, "reconnect called exactly once despite two streams expiring");
});

test("completedSegments accumulate across turns", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  let lastFull = "";
  streaming.onFinalTranscript = (text) => {
    lastFull = text;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Hello world",
    })
  );
  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "How are you",
    })
  );

  assert.equal(streaming.completedSegments.length, 2);
  assert.equal(lastFull, "Hello world How are you");
});

test("BYOK session.update is byte-for-byte today's payload when no VAD/language/noise options are passed", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);

  const connected = streaming.connect({
    apiKey: "sk-test",
    model: "gpt-4o-mini-transcribe",
    // keyterms stay ignored: the dictionary has no realtime channel yet.
    keyterms: ["OpenWhispr"],
    sampleRate: 24000,
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));

  const updates = socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((e) => e.type === "session.update");
  assert.equal(updates.length, 1, "exactly one session.update after session.created");
  assert.deepEqual(updates[0], {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: "gpt-4o-mini-transcribe" },
          turn_detection: {
            type: "server_vad",
            threshold: 0.6,
            silence_duration_ms: 600,
            prefix_padding_ms: 500,
          },
        },
      },
    },
  });

  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await connected;
  streaming.cleanup();
});

// -- #2050: the dictation language reaches the BYOK transcription config --

test("BYOK session.update pins the dictation language the caller selected (#2050)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe", language: "de" });

  const [update] = sentEvents(socket, "session.update");
  assert.deepEqual(update.session.audio.input.transcription, {
    model: "gpt-4o-mini-transcribe",
    language: "de",
  });
  streaming.cleanup();
});

test("BYOK session.update sends the base ISO-639-1 code and omits language for auto/blank", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const cases = [
    ["zh-TW", "zh"],
    [" PT ", "pt"],
    ["brx-IN", undefined],
    ["auto", undefined],
    ["", undefined],
    [undefined, undefined],
  ];
  for (const [language, expected] of cases) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe", language });

    const [update] = sentEvents(socket, "session.update");
    assert.equal(update.session.audio.input.transcription.language, expected, String(language));
    assert.equal(
      "language" in update.session.audio.input.transcription,
      expected !== undefined,
      `${String(language)} must not leave a language key on the wire`
    );
    streaming.cleanup();
  }
});

test("a later connect() without a language does not inherit the previous session's pin", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const first = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, first, { model: "gpt-4o-mini-transcribe", language: "de" });
  streaming.cleanup();

  const second = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, second, { model: "gpt-4o-mini-transcribe" });
  const [update] = sentEvents(second, "session.update");
  assert.equal("language" in update.session.audio.input.transcription, false);
  streaming.cleanup();
});

test("BYOK session.update is byte-for-byte the overridden payload when vadThreshold is passed (system socket)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);

  const connected = streaming.connect({
    apiKey: "sk-test",
    model: "gpt-4o-mini-transcribe",
    streamLabel: "system",
    vadThreshold: 0.3,
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));

  const updates = socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((e) => e.type === "session.update");
  assert.equal(updates.length, 1, "exactly one session.update after session.created");
  assert.deepEqual(updates[0], {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: "gpt-4o-mini-transcribe" },
          turn_detection: {
            type: "server_vad",
            threshold: 0.3,
            silence_duration_ms: 600,
            prefix_padding_ms: 500,
          },
        },
      },
    },
  });

  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await connected;
  streaming.cleanup();
});

test("dictation-style connect (inputRate 16000, custom socket factory) declares the 16kHz format and the same VAD", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  const factoryCalls = [];

  const connected = streaming.connect({
    apiKey: "tk-secret",
    model: "voxtral-mini-4b-realtime",
    inputRate: 16000,
    createSocket: () => {
      factoryCalls.push("called");
      return Promise.resolve(socket);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));

  const [update] = socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((e) => e.type === "session.update");
  assert.equal(factoryCalls.length, 1);
  assert.deepEqual(update.session.audio.input.format, { type: "audio/pcm", rate: 16000 });
  assert.equal(update.session.audio.input.transcription.model, "voxtral-mini-4b-realtime");
  assert.deepEqual(update.session.audio.input.turn_detection, {
    type: "server_vad",
    threshold: 0.6,
    silence_duration_ms: 600,
    prefix_padding_ms: 500,
  });
  assert.equal("noise_reduction" in update.session.audio.input, false);
  assert.equal("language" in update.session.audio.input.transcription, false);

  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await connected;
  streaming.cleanup();
});

test("a final that lands during disconnect()'s commit window reaches onFinalTranscript with its timestamp", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectPreconfigured(streaming, socket);

  const calls = [];
  streaming.onFinalTranscript = (text, timestamp) => calls.push({ text, timestamp });
  streaming.sendAudio(Buffer.alloc(1600, 1)); // audioBytesSent > 0 so disconnect() commits

  const disconnecting = streaming.disconnect();
  await new Promise((resolve) => setImmediate(resolve));

  const commits = socket.sent
    .filter((raw) => typeof raw === "string")
    .map((raw) => JSON.parse(raw))
    .filter((e) => e.type === "input_audio_buffer.commit");
  assert.equal(commits.length, 1, "disconnect() commits the trailing buffer");

  socket.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  socket.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "tail words",
    })
  );
  const result = await disconnecting;

  assert.equal(result.text, "tail words", "the tail is returned to the caller");
  assert.equal(calls.length, 1, "the tail also reaches the live onFinalTranscript handler");
  assert.equal(calls[0].text, "tail words");
  assert.equal(typeof calls[0].timestamp, "number");
});

// -- diagnostic logging: stream labels, VAD events, failed/empty turns --

test("transcription.failed is logged with the stream label and stays log-only (no onError, no segment)", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.streamLabel = "system";
  const logs = captureLogs(t);
  let errorCalled = false;
  streaming.onError = () => {
    errorCalled = true;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.failed",
      item_id: "item_1",
      error: { code: "audio_unintelligible", message: "audio too noisy" },
    })
  );

  const line = logs.find((entry) => entry.message.includes("turn transcription failed"));
  assert.ok(line, "failed turn must produce a debug line");
  assert.equal(line.level, "debug");
  assert.equal(line.meta.stream, "system");
  assert.equal(line.meta.itemId, "item_1");
  assert.equal(line.meta.error, "audio too noisy");
  assert.equal(errorCalled, false, "failed turns must not surface as errors");
  assert.equal(streaming.completedSegments.length, 0, "failed turns must not count as segments");
});

test("empty-transcript completed events are logged and add no segment", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.streamLabel = "system";
  streaming.audioBytesSent = 4800;
  const logs = captureLogs(t);
  let finalCalled = false;
  streaming.onFinalTranscript = () => {
    finalCalled = true;
  };

  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_2",
      transcript: "   ",
    })
  );

  const line = logs.find((entry) => entry.message.includes("turn completed with empty transcript"));
  assert.ok(line, "empty completion must produce a debug line");
  assert.equal(line.meta.stream, "system");
  assert.equal(line.meta.itemId, "item_2");
  assert.equal(line.meta.audioBytesSent, 4800);
  assert.equal(finalCalled, false);
  assert.equal(streaming.completedSegments.length, 0);
});

test("VAD events log first-3-then-every-50th with streamLabel and audioBytesSent", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  streaming.streamLabel = "system";
  streaming.audioBytesSent = 1234;
  const logs = captureLogs(t);
  const vadLines = () => logs.filter((entry) => entry.message.includes("VAD event"));

  streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.speech_stopped" }));
  streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.committed" }));
  assert.equal(vadLines().length, 3, "first 3 events all log");
  assert.equal(vadLines()[0].meta.stream, "system");
  assert.equal(vadLines()[0].meta.event, "input_audio_buffer.speech_started");
  assert.equal(vadLines()[0].meta.audioBytesSent, 1234);

  // Events 4..49 are throttled; the 50th logs again.
  for (let i = 4; i <= 49; i++) {
    streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.committed" }));
  }
  assert.equal(vadLines().length, 3, "events 4..49 stay silent");
  streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  assert.equal(vadLines().length, 4, "the 50th event logs");
  assert.equal(vadLines()[3].meta.count, 50);

  assert.equal(streaming.speechStartedCount, 2, "only speech_started increments the counter");
});

test("disconnect summary carries streamLabel and speechStartedCount", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  const connected = streaming.connect({
    apiKey: "key",
    preconfigured: true,
    streamLabel: "system",
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  await connected;

  socket.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  socket.emit("message", JSON.stringify({ type: "input_audio_buffer.speech_started" }));

  const logs = captureLogs(t);
  await streaming.disconnect();

  const line = logs.find((entry) => entry.message === "OpenAI Realtime disconnect");
  assert.ok(line, "disconnect must log a summary");
  assert.equal(line.meta.stream, "system");
  assert.equal(line.meta.speechStartedCount, 2);
  assert.equal(line.meta.segments, 0);
  assert.equal(line.meta.audioBytesSent, 0);
});

test("preconfigured session.created echoes the server VAD config and format into the log", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  const logs = captureLogs(t);

  const connected = streaming.connect({
    apiKey: "key",
    preconfigured: true,
    streamLabel: "system",
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit(
    "message",
    JSON.stringify({
      type: "session.created",
      session: {
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            turn_detection: { type: "server_vad", threshold: 0.5, silence_duration_ms: 600 },
          },
        },
      },
    })
  );
  await connected;

  const lines = logs.filter((entry) => entry.message.includes("session created (preconfigured)"));
  assert.equal(lines.length, 1, "server config echo logs once per socket");
  assert.equal(lines[0].meta.stream, "system");
  assert.deepEqual(lines[0].meta.turnDetection, {
    type: "server_vad",
    threshold: 0.5,
    silence_duration_ms: 600,
  });
  assert.deepEqual(lines[0].meta.inputFormat, { type: "audio/pcm", rate: 24000 });
  streaming.cleanup();
});

test("without a streamLabel (dictation) log metadata carries no stream key", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const logs = captureLogs(t);

  await streaming.disconnect();

  const line = logs.find((entry) => entry.message === "OpenAI Realtime disconnect");
  assert.ok(line);
  assert.equal("stream" in line.meta, false, "unlabelled sockets keep today's metadata shape");
});

// -- gpt-live-transcribe: no server VAD, the client commits the turn on stop --

const LIVE_UPDATE_BODY = {
  type: "session.update",
  session: {
    type: "transcription",
    audio: {
      input: {
        format: { type: "audio/pcm", rate: 24000 },
        transcription: { model: "gpt-live-transcribe" },
        turn_detection: null,
      },
    },
  },
};

const completedEvent = (transcript) =>
  JSON.stringify({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_1",
    transcript,
  });

test("gpt-live-transcribe session.update disables server VAD and omits the auto language hint", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, {
    model: "gpt-live-transcribe",
    language: "auto",
    vadThreshold: 0.3,
  });

  const updates = sentEvents(socket, "session.update");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], LIVE_UPDATE_BODY);
  assert.ok(socket.sent[0].includes('"turn_detection":null'), "null is on the wire, not dropped");
  streaming.cleanup();
});

test("gpt-live-transcribe session.update sends the selected language as an array", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-live-transcribe", language: "de" });

  const [update] = sentEvents(socket, "session.update");
  assert.deepEqual(update.session.audio.input.transcription, {
    model: "gpt-live-transcribe",
    languages: ["de"],
  });
  streaming.cleanup();
});

test("legacy models keep the server_vad block byte-for-byte", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  for (const model of ["gpt-4o-mini-transcribe", "gpt-4o-transcribe"]) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { model });

    const [update] = sentEvents(socket, "session.update");
    assert.equal(update.session.audio.input.transcription.model, model);
    assert.deepEqual(
      update.session.audio.input.turn_detection,
      { type: "server_vad", threshold: 0.6, silence_duration_ms: 600, prefix_padding_ms: 500 },
      model
    );
    streaming.cleanup();
  }
});

test("gpt-live-transcribe stop: disconnect() commits once, then consumes the .completed final it triggered", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
  const partials = [];
  const finals = [];
  streaming.onPartialTranscript = (text) => partials.push(text);
  streaming.onFinalTranscript = (text, timestamp) => finals.push({ text, timestamp });

  // Partials stream during speech with no speech_started/speech_stopped around them.
  for (const delta of ["Hello", " world"]) {
    socket.emit(
      "message",
      JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta })
    );
  }
  streaming.sendAudio(Buffer.alloc(4800, 1));

  const disconnecting = streaming.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  assert.equal(finals.length, 0, "the final only exists once the server answers the commit");

  socket.emit(
    "message",
    JSON.stringify({ type: "input_audio_buffer.committed", item_id: "item_1" })
  );
  socket.emit("message", completedEvent("Hello world."));
  const result = await disconnecting;

  assert.deepEqual(partials, ["Hello", "Hello world"]);
  assert.deepEqual(result, {
    text: "Hello world.",
    model: "gpt-live-transcribe",
    finalStatus: "completed",
  });
  assert.deepEqual(
    finals.map((f) => f.text),
    ["Hello world."]
  );
  assert.equal(typeof finals[0].timestamp, "number", "timestamp falls back without speech_started");
  assert.equal(streaming.speechStartedCount, 0);
  assert.equal(
    sentEvents(socket, "input_audio_buffer.commit").length,
    1,
    "still exactly one commit"
  );
  assert.equal(socket.readyState, WS.CLOSED);
});

test("gpt-live-transcribe stop with no audio sent never commits (an empty commit is a server error)", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-live-transcribe" });

  const result = await streaming.disconnect();

  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);
  assert.equal(result.text, "");
  assert.equal(result.finalStatus, "failed");
  assert.equal(socket.readyState, WS.CLOSED);
});

test("gpt-live-transcribe stop outlives the legacy 3 s commit budget; legacy keeps it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (async () => {
    const OpenAIRealtimeStreaming = (await load()).default;
    const settle = async () => new Promise((resolve) => setImmediate(resolve));

    const live = new OpenAIRealtimeStreaming();
    const liveSocket = makeFakeSocket(WS.CONNECTING);
    await connectByok(live, liveSocket, { model: "gpt-live-transcribe" });
    live.sendAudio(Buffer.alloc(4800, 1));
    let liveSettled = false;
    const liveDisconnect = live.disconnect().then((result) => {
      liveSettled = true;
      return result;
    });
    await settle();
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(liveSettled, false, "a long dictation's final trails stop by more than 3 s");
    emitCommit(liveSocket);
    liveSocket.emit("message", completedEvent("late tail"));
    assert.equal((await liveDisconnect).text, "late tail");

    const legacy = new OpenAIRealtimeStreaming();
    const legacySocket = makeFakeSocket(WS.CONNECTING);
    await connectByok(legacy, legacySocket, { model: "gpt-4o-mini-transcribe" });
    legacy.sendAudio(Buffer.alloc(4800, 1));
    let legacySettled = false;
    const legacyDisconnect = legacy.disconnect().then((result) => {
      legacySettled = true;
      return result;
    });
    await settle();
    t.mock.timers.tick(3000);
    assert.deepEqual(await legacyDisconnect, { text: "", model: "gpt-4o-mini-transcribe" });
    assert.equal(legacySettled, true);
  })();
});

test("an empty or failed committed turn ends the stop wait at once instead of stalling for the budget", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const terminalEvents = [
    completedEvent("   "),
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.failed",
      item_id: "item_1",
      error: { code: "audio_unintelligible", message: "audio too noisy" },
    }),
  ];
  for (const [index, terminal] of terminalEvents.entries()) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
    let finalCalled = false;
    streaming.onFinalTranscript = () => {
      finalCalled = true;
    };
    streaming.sendAudio(Buffer.alloc(4800, 1));

    const disconnecting = streaming.disconnect();
    await new Promise((resolve) => setImmediate(resolve));
    emitCommit(socket);
    socket.emit("message", terminal);
    const result = await Promise.race([
      disconnecting,
      new Promise((_, reject) => setTimeout(() => reject(new Error("stop stalled")), 500)),
    ]);

    assert.equal(result.text, "");
    assert.equal(result.finalStatus, index === 0 ? "completed" : "failed");
    assert.equal(finalCalled, false);
    assert.equal(streaming._onTurnSettled, null, "hook is released once the wait ends");
  }
});

test("a socket that closes during the live commit wait fails rather than returning its partial", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
  streaming.sendAudio(Buffer.alloc(4800, 1));
  socket.emit(
    "message",
    JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "preview" })
  );

  const disconnecting = streaming.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.CLOSED;
  socket.emit("close", 1006, Buffer.from(""));
  const result = await Promise.race([
    disconnecting,
    new Promise((_, reject) => setTimeout(() => reject(new Error("stop stalled")), 500)),
  ]);

  assert.equal(result.text, "");
  assert.equal(result.finalStatus, "failed");
  assert.equal(streaming.ws, null);
});

test("gpt-live-transcribe pairs the terminal with the committed item even if acknowledgment is late", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
  streaming.sendAudio(Buffer.alloc(4800, 1));

  socket.emit("message", completedEvent("outside this stop"));
  const stopping = streaming.disconnect();
  socket.emit("message", completedEvent("matched final"));
  socket.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "other",
      transcript: "unrelated final",
    })
  );
  assert.equal(socket.readyState, WS.OPEN);
  emitCommit(socket);
  assert.deepEqual(await stopping, {
    text: "matched final",
    model: "gpt-live-transcribe",
    finalStatus: "completed",
  });
});

test("gpt-live-transcribe rejects a commit timeout or server error with no final", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const OpenAIRealtimeStreaming = (await load()).default;
  for (const rejectsCommit of [false, true]) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
    streaming.sendAudio(Buffer.alloc(4800, 1));

    const stopping = streaming.disconnect();
    if (rejectsCommit) {
      socket.emit(
        "message",
        JSON.stringify({ type: "error", error: { code: "input_audio_buffer_commit_empty" } })
      );
    } else {
      emitCommit(socket);
      t.mock.timers.tick(30000);
    }
    assert.deepEqual(await stopping, {
      text: "",
      model: "gpt-live-transcribe",
      finalStatus: "failed",
    });
    assert.equal(socket.readyState, WS.CLOSED);
  }
});

test("gpt-live-transcribe cancels before or during stop without issuing another commit", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  for (const stoppedFirst of [false, true]) {
    const streaming = new OpenAIRealtimeStreaming();
    const socket = makeFakeSocket(WS.CONNECTING);
    await connectByok(streaming, socket, { model: "gpt-live-transcribe" });
    streaming.sendAudio(Buffer.alloc(4800, 1));

    const pending = stoppedFirst ? [streaming.disconnect(), streaming.disconnect()] : [];
    const aborted = await streaming.disconnect({ commit: false });
    assert.deepEqual(aborted, { text: "", model: "gpt-live-transcribe", finalStatus: "aborted" });
    for (const stopping of pending) assert.deepEqual(await stopping, aborted);
    assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, stoppedFirst ? 1 : 0);
    assert.equal(socket.readyState, WS.CLOSED);
  }
});

test("gpt-live-transcribe drains audio captured before configuration even if no more frames arrive", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.OPEN);
  const connecting = streaming.connect({
    model: "gpt-live-transcribe",
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streaming.sendAudio(Buffer.alloc(4800, 1)), false);
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, 0);
  socket.emit("message", JSON.stringify({ type: "session.created" }));
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, 0);
  socket.emit("message", JSON.stringify({ type: "session.updated" }));
  await connecting;
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, 1);
  const stopping = streaming.disconnect();
  emitCommit(socket);
  socket.emit("message", completedEvent("buffered speech"));
  assert.equal((await stopping).text, "buffered speech");
});

// -- gpt-live-transcribe meeting turns --

const START_CAPTURE_MS = 1_795_000_000_000;
const FRAME_MS = 100;

async function connectLiveMeeting(t, extraOptions = {}) {
  const Streaming = (await load()).default;
  const streaming = new Streaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  t.after(() => streaming.cleanup());
  await connectByok(streaming, socket, {
    model: "gpt-live-transcribe",
    manualMeetingTurns: true,
    ...extraOptions,
  });
  return { streaming, socket };
}

function sendMeetingFrames(streaming, count, startFrame = 0, audible = true) {
  const pcm = Buffer.alloc(4800);
  if (audible) {
    for (let offset = 0; offset < pcm.length; offset += 2) {
      pcm.writeInt16LE(Math.round(Math.sin(((offset / 2) * Math.PI) / 40) * 2400), offset);
    }
  }
  for (let frame = startFrame; frame < startFrame + count; frame++) {
    assert.equal(streaming.sendAudio(pcm, START_CAPTURE_MS + frame * FRAME_MS), true);
  }
}

function emitMeetingFinal(socket, itemId, transcript) {
  socket.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript,
    })
  );
}

test("GPT Live meeting publishes a rolling final and commits fresh audio on Stop", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t);
  const finals = [];
  const partials = [];
  streaming.onFinalTranscript = (text, start, end) => finals.push({ text, start, end });
  streaming.onPartialTranscript = (text) => partials.push(text);

  sendMeetingFrames(streaming, 3);
  socket.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "first",
      content_index: 0,
      delta: "First",
    })
  );
  assert.equal(partials.at(-1), "First");
  assert.equal(finals.length, 0);

  sendMeetingFrames(streaming, 102, 3);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  emitCommit(socket, "first");
  emitMeetingFinal(socket, "first", "First result.");
  assert.equal(finals[0].text, "First result.");
  assert.equal(socket.readyState, WS.OPEN);

  sendMeetingFrames(streaming, 4, 105);
  const stopping = streaming.disconnect();
  const duplicateStop = streaming.disconnect();
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
  emitCommit(socket, "tail");
  emitMeetingFinal(socket, "tail", "Last words.");

  const result = await stopping;
  assert.deepEqual(await duplicateStop, result);
  assert.equal(result.finalStatus, "completed");
  assert.notEqual(result.partialTranscript, true);
  assert.deepEqual(
    finals.map((final) => final.text),
    ["First result.", "First result. Last words."]
  );
  assert.ok(finals.every(({ start, end }) => Number.isFinite(start) && end > start));
  assert.ok(finals[1].start >= finals[0].end, "the Stop item owns the later audio only");
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
  assert.equal(socket.readyState, WS.CLOSED);
});

test("GPT Live meeting holds a newer terminal until an older item settles", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t);
  const finals = [];
  streaming.onFinalTranscript = (text) => finals.push(text);

  sendMeetingFrames(streaming, 105);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  sendMeetingFrames(streaming, 4, 105);
  const stopping = streaming.disconnect();
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
  emitMeetingFinal(socket, "tail", "Later.");
  emitCommit(socket, "tail", "first");
  assert.deepEqual(finals, []);

  emitCommit(socket, "first", null);
  assert.deepEqual(finals, []);
  assert.equal(socket.readyState, WS.OPEN);
  emitMeetingFinal(socket, "first", "Earlier.");

  assert.equal((await stopping).finalStatus, "completed");
  assert.deepEqual(finals, ["Earlier.", "Earlier. Later."]);
  assert.equal(socket.readyState, WS.CLOSED);
});

for (const terminal of ["failed", "missing"]) {
  test(`GPT Live meeting marks the transcript incomplete after a ${terminal} Stop item`, async (t) => {
    if (terminal === "missing") t.mock.timers.enable({ apis: ["setTimeout"] });
    const { streaming, socket } = await connectLiveMeeting(t);
    const finals = [];
    streaming.onFinalTranscript = (text) => finals.push(text);
    sendMeetingFrames(streaming, 105);
    emitCommit(socket, "first");
    emitMeetingFinal(socket, "first", "Kept result.");

    sendMeetingFrames(streaming, 4, 105);
    const stopping = streaming.disconnect();
    assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
    emitCommit(socket, "tail");
    if (terminal === "failed") {
      socket.emit(
        "message",
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "tail",
          content_index: 0,
          error: { code: "audio_unintelligible" },
        })
      );
    } else {
      t.mock.timers.tick(60_000);
    }

    const result = await stopping;
    assert.equal(result.finalStatus, "failed");
    assert.equal(result.partialTranscript, true);
    assert.deepEqual(finals, ["Kept result."]);
    assert.equal(socket.readyState, WS.CLOSED);
  });
}

test("GPT Live meeting skips rolling and Stop commits for silence only", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t);
  const finals = [];
  streaming.onFinalTranscript = (text) => finals.push(text);
  sendMeetingFrames(streaming, 120, 0, false);

  const stopping = streaming.disconnect();
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);
  const result = await stopping;
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);
  assert.equal(result.text, "");
  assert.notEqual(result.partialTranscript, true);
  assert.deepEqual(finals, []);
  assert.equal(socket.readyState, WS.CLOSED);
});

test("GPT Live meeting abort drops a completed item buffered behind an older turn", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t);
  const finals = [];
  streaming.onFinalTranscript = (text) => finals.push(text);

  sendMeetingFrames(streaming, 105);
  emitCommit(socket, "first");
  sendMeetingFrames(streaming, 4, 105);
  const stopping = streaming.disconnect();
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
  emitCommit(socket, "tail");
  emitMeetingFinal(socket, "tail", "Unpublished tail.");
  assert.deepEqual(finals, []);

  const aborted = await streaming.disconnect({ commit: false });
  assert.equal(aborted.finalStatus, "aborted");
  assert.equal((await stopping).finalStatus, "aborted");
  assert.deepEqual(finals, []);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 2);
  assert.equal(socket.readyState, WS.CLOSED);
});

test("GPT Live meeting commits at a quiet boundary and drops further idle silence", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t);
  sendMeetingFrames(streaming, 4);
  sendMeetingFrames(streaming, 8, 4, false);

  const appendCount = sentEvents(socket, "input_audio_buffer.append").length;
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  emitCommit(socket, "first");
  emitMeetingFinal(socket, "first", "Finished turn.");

  sendMeetingFrames(streaming, 10, 12, false);
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, appendCount);
  const result = await streaming.disconnect();
  assert.equal(result.finalStatus, "completed");
  assert.equal(result.text, "Finished turn.");
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
});

test(
  "GPT Live meeting Stop settles when the final callback throws",
  { timeout: 1000 },
  async (t) => {
    const { streaming, socket } = await connectLiveMeeting(t);
    let delivered = 0;
    streaming.onFinalTranscript = () => {
      delivered++;
      throw new Error("Renderer disconnected");
    };

    sendMeetingFrames(streaming, 4);
    const stopping = streaming.disconnect();
    assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
    emitCommit(socket, "tail");
    emitMeetingFinal(socket, "tail", "Only final.");

    const result = await stopping;
    assert.equal(delivered, 1);
    assert.equal(result.finalStatus, "failed");
    assert.equal(result.partialTranscript, true);
    assert.equal(socket.readyState, WS.CLOSED);
  }
);

test(
  "GPT Live meeting stops accepting audio and drains immediately when its session expires",
  { timeout: 1000 },
  async (t) => {
    const { streaming, socket } = await connectLiveMeeting(t);
    const expirations = [];
    streaming.onSessionExpired = (event) => expirations.push(event);
    sendMeetingFrames(streaming, 2);
    const appendCount = sentEvents(socket, "input_audio_buffer.append").length;

    socket.emit("message", JSON.stringify({ type: "error", error: { code: "session_expired" } }));

    assert.deepEqual(expirations, [{ proactive: false }]);
    assert.equal(
      streaming.sendAudio(Buffer.alloc(4800, 1), START_CAPTURE_MS + 2 * FRAME_MS),
      false
    );
    assert.equal(sentEvents(socket, "input_audio_buffer.append").length, appendCount);

    const drained = await streaming.disconnect();
    assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);
    assert.equal(drained.finalStatus, "failed");
    assert.equal(drained.partialTranscript, true);

    const idle = await connectLiveMeeting(t);
    idle.streaming.onSessionExpired = () => {};
    idle.socket.emit(
      "message",
      JSON.stringify({ type: "error", error: { code: "session_expired" } })
    );
    const idleDrained = await idle.streaming.disconnect();
    assert.equal(sentEvents(idle.socket, "input_audio_buffer.commit").length, 0);
    assert.equal(idleDrained.finalStatus, "completed");
    assert.equal(idleDrained.partialTranscript, false);
  }
);

test("GPT Live meeting mic channel gates ambient room noise while preserving 200 ms onset pre-roll", async (t) => {
  const { streaming, socket } = await connectLiveMeeting(t, { streamLabel: "mic" });
  const finals = [];
  streaming.onFinalTranscript = (text, start, end) => finals.push({ text, start, end });

  // Ambient mic room noise (~0.004 RMS): above the 0.002 digital floor, below 0.006 mic speech.
  const roomNoise = Buffer.alloc(4800);
  for (let offset = 0; offset < roomNoise.length; offset += 2) {
    roomNoise.writeInt16LE(offset % 4 === 0 ? 130 : -130, offset);
  }
  for (let frame = 0; frame < 5; frame++) {
    assert.equal(streaming.sendAudio(roomNoise, START_CAPTURE_MS + frame * FRAME_MS), true);
  }
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, 0);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);

  // 300 ms of speech starting at +500 ms flushes 200 ms of pre-roll (+300..+500 ms) ahead of it.
  sendMeetingFrames(streaming, 3, 5);
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, 5);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 0);

  // 800 ms of ambient room noise closes the turn via END_SILENCE_MS instead of waiting 10 s.
  for (let frame = 8; frame < 16; frame++) {
    assert.equal(streaming.sendAudio(roomNoise, START_CAPTURE_MS + frame * FRAME_MS), true);
  }
  const appendAfterCommit = sentEvents(socket, "input_audio_buffer.append").length;
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  emitCommit(socket, "mic_1");
  emitMeetingFinal(socket, "mic_1", "Clear mic speech.");

  assert.equal(finals.length, 1);
  assert.equal(finals[0].start, START_CAPTURE_MS + 5 * FRAME_MS);
  assert.equal(finals[0].end, START_CAPTURE_MS + 8 * FRAME_MS);

  // Subsequent idle room noise stays gated with zero wire traffic.
  for (let frame = 16; frame < 30; frame++) {
    assert.equal(streaming.sendAudio(roomNoise, START_CAPTURE_MS + frame * FRAME_MS), true);
  }
  assert.equal(sentEvents(socket, "input_audio_buffer.append").length, appendAfterCommit);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
});

test("GPT Live meeting forwards logprobs, reports commit errors, and exposes unsent cold-start audio", async (t) => {
  const Streaming = (await load()).default;
  const cold = new Streaming();
  cold.beginConnecting();
  const sample = Buffer.from([1, 2, 3, 4]);
  assert.equal(cold.sendAudio(sample, START_CAPTURE_MS), false);
  assert.deepEqual(cold.takeUnsentAudio(), [{ buffer: sample, capturedAt: START_CAPTURE_MS }]);
  assert.deepEqual(cold.takeUnsentAudio(), []);

  const { streaming, socket } = await connectLiveMeeting(t, { streamLabel: "system" });
  const finals = [];
  const losses = [];
  streaming.onFinalTranscript = (text, start, end, meta) => finals.push({ text, start, end, meta });
  streaming.onConnectionLost = (err) => losses.push(err.message);

  sendMeetingFrames(streaming, 105);
  const [firstCommit] = sentEvents(socket, "input_audio_buffer.commit");
  emitCommit(socket, "sys_1");
  socket.emit(
    "message",
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "sys_1",
      content_index: 0,
      transcript: "Measured turn.",
      logprobs: [{ logprob: -0.2 }, { logprob: -0.4 }],
    })
  );
  assert.equal(finals.length, 1);
  assert.ok(Math.abs(finals[0].meta.avgLogprob - -0.3) < 1e-6);

  sendMeetingFrames(streaming, 105, 105);
  const commits = sentEvents(socket, "input_audio_buffer.commit");
  assert.equal(commits.length, 2);
  assert.notEqual(commits[1].event_id, firstCommit.event_id);
  socket.emit(
    "message",
    JSON.stringify({
      type: "error",
      error: { code: "commit_failed", message: "Commit rejected", event_id: commits[1].event_id },
    })
  );
  assert.deepEqual(losses, ["Meeting transcription commit stalled"]);
  assert.equal(socket.readyState, WS.CLOSED);
});

test("GPT Live meeting 10 s ranged system turn splits across speakers during diarization merge", async (t) => {
  const DiarizationManager = require("../../src/helpers/diarization");
  const { streaming, socket } = await connectLiveMeeting(t, { streamLabel: "system" });
  const finals = [];
  streaming.onFinalTranscript = (text, start, end) => finals.push({ text, start, end });

  sendMeetingFrames(streaming, 100);
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  emitCommit(socket, "multi_1");
  emitMeetingFinal(
    socket,
    "multi_1",
    "Alice opens the design review. Bob takes the follow-up action item."
  );

  assert.equal(finals.length, 1);
  const origin = streaming.captureClock.firstSampleAt;
  const transcriptSegments = [
    {
      id: "seg-1",
      source: "system",
      text: finals[0].text,
      timestamp: (finals[0].start - origin) / 1000,
      endTimestamp: (finals[0].end - origin) / 1000,
    },
  ];
  const diarizationSegments = [
    { start: 0, end: 4.8, speaker: "speaker_00" },
    { start: 4.8, end: 10.0, speaker: "speaker_01" },
  ];

  const merged = DiarizationManager.prototype.mergeWithTranscript(
    transcriptSegments,
    diarizationSegments,
    { diarizedSource: "system" }
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((part) => ({ speaker: part.speaker, text: part.text })),
    [
      { speaker: "speaker_0", text: "Alice opens the design review." },
      { speaker: "speaker_1", text: "Bob takes the follow-up action item." },
    ]
  );
});

test("GPT Live meeting end-to-end over loopback WebSocket streams mic and system into live Markdown and drains on Stop", async (t) => {
  const Streaming = (await load()).default;
  const { resolveMeetingTranscriptionOptions } =
    await import("../../src/helpers/meetingTranscriptionRouting.js");
  const { sendMeetingStreamingAudio } = require("../../src/helpers/meetingStreamingProviders.js");
  const { transcriptionModelsForContext } =
    await import("../../src/models/appTranscriptionProviders.js");
  const { reduceMeetingSegmentEvent } = await import("../../src/stores/meetingSegmentReducer.ts");
  const { formatMd } = require("../../src/helpers/transcriptFormatter.js");
  const { registryData } = require("../../src/models/registryData.js");

  const sessionUpdates = [];
  const transcriptScripts = [
    ["Remote speaker ", "starts the meeting."],
    ["User wraps up ", "before stopping."],
  ];
  let scriptIndex = 0;

  const wss = new WS.WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => wss.close(() => resolve())));
  await new Promise((resolve) => wss.once("listening", resolve));
  const { port } = wss.address();

  wss.on("connection", (serverSocket, req) => {
    assert.equal(req.headers.authorization, "Bearer sk-live-e2e");
    let previousItemId = null;
    let commitSeq = 0;
    let activeScript = null;
    let activeItemId = null;
    let appendedForTurn = 0;

    serverSocket.send(JSON.stringify({ type: "session.created", session: {} }));
    serverSocket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "session.update") {
        sessionUpdates.push(msg.session);
        serverSocket.send(JSON.stringify({ type: "session.updated", session: msg.session }));
        return;
      }
      if (msg.type === "input_audio_buffer.append") {
        const bytes = Buffer.from(msg.audio, "base64").length;
        assert.equal(bytes % 2, 0);
        if (!activeItemId) {
          commitSeq += 1;
          activeItemId = `srv_item_${scriptIndex}_${commitSeq}`;
          activeScript = transcriptScripts[scriptIndex++] ?? ["Extra turn."];
          appendedForTurn = 0;
        }
        appendedForTurn += bytes;
        if (appendedForTurn === bytes && activeScript[0]) {
          serverSocket.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.delta",
              item_id: activeItemId,
              content_index: 0,
              delta: activeScript[0],
            })
          );
        }
        return;
      }
      if (msg.type === "input_audio_buffer.commit") {
        const itemId = activeItemId ?? `srv_empty_${++commitSeq}`;
        const fullTranscript = activeScript ? activeScript.join("") : "";
        serverSocket.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: itemId,
            previous_item_id: previousItemId,
          })
        );
        previousItemId = itemId;
        activeItemId = null;
        activeScript = null;
        setImmediate(() => {
          serverSocket.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              item_id: itemId,
              content_index: 0,
              transcript: fullTranscript,
            })
          );
        });
      }
    });
  });

  const byokProviders = registryData.transcriptionProviders
    .map((p) => ({ ...p, models: transcriptionModelsForContext(p.id, p.models, "meeting") }))
    .filter((p) => p.models.length > 0);
  const route = resolveMeetingTranscriptionOptions({
    transcriptionMode: "providers",
    selectedProvider: "openai",
    selectedModel: "gpt-live-transcribe",
    language: "en",
    byokProviders,
    keyterms: ["OpenWhispr"],
  });
  assert.equal(route.provider, "openai-realtime");
  assert.equal(route.model, "gpt-live-transcribe");

  let segCounter = 0;
  let state = { segments: [], micPartial: "", systemPartial: "" };
  const deps = {
    mintSegmentId: () => `seg-${++segCounter}`,
    decorateFinal: (seg) => ({
      ...seg,
      speaker: seg.source === "mic" ? "you" : "speaker_0",
    }),
  };

  const mic = new Streaming();
  const system = new Streaming();
  t.after(() => {
    mic.cleanup();
    system.cleanup();
  });

  for (const [source, client] of [
    ["mic", mic],
    ["system", system],
  ]) {
    client.onPartialTranscript = (text) => {
      state = reduceMeetingSegmentEvent(state, { text, source, type: "partial" }, deps).state;
    };
    client.onFinalTranscript = (_fullText, start, end) => {
      const latest = client.completedSegments.at(-1);
      state = reduceMeetingSegmentEvent(
        state,
        {
          text: latest,
          source,
          type: "final",
          timestamp: (start - START_CAPTURE_MS) / 1000,
          endTimestamp: (end - START_CAPTURE_MS) / 1000,
        },
        deps
      ).state;
    };
  }

  await Promise.all(
    [
      ["mic", mic],
      ["system", system],
    ].map(([source, client]) =>
      client.connect({
        model: route.model,
        language: route.language,
        mode: route.mode,
        streamLabel: source,
        manualMeetingTurns: true,
        createSocket: async () =>
          new WS(`ws://127.0.0.1:${port}`, { headers: { Authorization: "Bearer sk-live-e2e" } }),
      })
    )
  );

  assert.equal(sessionUpdates.length, 2);
  for (const update of sessionUpdates) {
    assert.equal(update.audio.input.transcription.model, "gpt-live-transcribe");
    assert.deepEqual(update.audio.input.transcription.languages, ["en"]);
    assert.equal(update.audio.input.turn_detection, null);
  }

  // System speaks for 400 ms, then pauses 800 ms -> mid-meeting rolling commit & Markdown export.
  const speechPcm = Buffer.alloc(4800);
  for (let offset = 0; offset < speechPcm.length; offset += 2) {
    speechPcm.writeInt16LE(Math.round(Math.sin(((offset / 2) * Math.PI) / 40) * 2400), offset);
  }
  const silentPcm = Buffer.alloc(4800);

  sendMeetingStreamingAudio(system, speechPcm, START_CAPTURE_MS);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.systemPartial, "Remote speaker ");

  for (let f = 1; f < 4; f++) {
    sendMeetingStreamingAudio(system, speechPcm, START_CAPTURE_MS + f * FRAME_MS);
  }
  for (let f = 4; f < 12; f++) {
    sendMeetingStreamingAudio(system, silentPcm, START_CAPTURE_MS + f * FRAME_MS);
  }
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(state.segments.length, 1);
  assert.equal(state.systemPartial, "");
  const noteMeta = {
    id: 42,
    title: "Weekly Sync",
    created_at: "2026-12-10T15:00:00.000Z",
  };
  const midMeetingMd = formatMd(noteMeta, state.segments, { speaker_0: "Alex" });
  assert.match(midMeetingMd, /Alex/);
  assert.match(midMeetingMd, /Remote speaker starts the meeting\./);

  // Mic speaks right before Stop -> Stop commits & drains the final turn before closing.
  for (let f = 12; f < 16; f++) {
    sendMeetingStreamingAudio(mic, speechPcm, START_CAPTURE_MS + f * FRAME_MS);
  }
  const [micResult, systemResult] = await Promise.all([mic.disconnect(), system.disconnect()]);
  assert.equal(micResult.finalStatus, "completed");
  assert.equal(systemResult.finalStatus, "completed");
  assert.equal(micResult.partialTranscript, false);
  assert.equal(systemResult.partialTranscript, false);

  assert.equal(state.segments.length, 2);
  assert.deepEqual(
    state.segments.map((s) => ({ source: s.source, text: s.text })),
    [
      { source: "system", text: "Remote speaker starts the meeting." },
      { source: "mic", text: "User wraps up before stopping." },
    ]
  );
  const finalMd = formatMd(noteMeta, state.segments, { speaker_0: "Alex" });
  assert.match(finalMd, /Remote speaker starts the meeting\./);
  assert.match(finalMd, /User wraps up before stopping\./);
});

test("preconfigured sessions adopt the model the server minted (session.created echo) and never send session.update", async (t) => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const logs = captureLogs(t);
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);

  const connected = streaming.connect({
    apiKey: "cs-secret",
    preconfigured: true,
    // The desktop's BYOK default; the server decides the managed model and
    // pins the language when it mints the secret.
    model: "gpt-4o-mini-transcribe",
    language: "de",
    createSocket: async () => socket,
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.readyState = WS.OPEN;
  socket.emit(
    "message",
    JSON.stringify({
      type: "session.created",
      session: {
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            transcription: { model: "gpt-live-transcribe", language: null },
            turn_detection: null,
          },
        },
      },
    })
  );
  await connected;

  assert.equal(streaming.model, "gpt-live-transcribe");
  assert.equal(sentEvents(socket, "session.update").length, 0);
  const line = logs.find((entry) => entry.message.includes("session created (preconfigured)"));
  assert.equal(line.meta.model, "gpt-live-transcribe");
  assert.equal(line.meta.turnDetection, null);
  streaming.cleanup();

  // No echo (older servers, bare mocks): the caller's model stands.
  const bare = new OpenAIRealtimeStreaming();
  await connectPreconfigured(bare, makeFakeSocket(WS.CONNECTING));
  assert.equal(bare.model, "gpt-4o-mini-transcribe");
  bare.cleanup();
});

test("stop keeps the socket open until every committed VAD turn settles", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.committed", item_id: "first" });
  const stopping = streaming.disconnect();
  emit({ type: "input_audio_buffer.committed", item_id: "tail", previous_item_id: "first" });
  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "first",
    transcript: "First sentence.",
  });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(socket.readyState, WS.OPEN, "the earlier turn cannot close out the tail");
    emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "tail",
      transcript: "Last sentence.",
    });
    assert.equal((await stopping).text, "First sentence. Last sentence.");
  } finally {
    streaming.cleanup();
    await stopping;
  }
});

test("an empty stop commit still waits for an already committed VAD transcript", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.committed", item_id: "vad-turn" });
  const stopping = streaming.disconnect();
  emit({
    type: "error",
    error: { code: "input_audio_buffer_commit_empty", message: "buffer too small" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(socket.readyState, WS.OPEN, "an empty buffer says nothing about pending ASR");
    emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "vad-turn",
      transcript: "Already committed speech.",
    });
    assert.equal((await stopping).text, "Already committed speech.");
  } finally {
    streaming.cleanup();
    await stopping;
  }
});

test("a failed VAD turn settles only itself while another transcript is pending", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.committed", item_id: "noisy" });
  emit({ type: "input_audio_buffer.committed", item_id: "speech" });
  const stopping = streaming.disconnect();
  emit({
    type: "error",
    error: { code: "input_audio_buffer_commit_empty", message: "commit_empty" },
  });
  emit({
    type: "conversation.item.input_audio_transcription.failed",
    item_id: "noisy",
    error: { code: "audio_unintelligible", message: "audio too noisy" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(socket.readyState, WS.OPEN, "a failed turn cannot discard another turn");
    emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "speech",
      transcript: "Keep this speech.",
    });
    assert.equal((await stopping).text, "Keep this speech.");
  } finally {
    streaming.cleanup();
    await stopping;
  }
});

test("an earlier final cannot finish stop before the trailing commit is acknowledged", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.committed", item_id: "earlier" });
  const stopping = streaming.disconnect();
  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "earlier",
    transcript: "Earlier speech.",
  });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(socket.readyState, WS.OPEN, "stop must still await its own commit response");
    emit({ type: "input_audio_buffer.committed", item_id: "tail", previous_item_id: "earlier" });
    emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "tail",
      transcript: "Trailing speech.",
    });
    assert.equal((await stopping).text, "Earlier speech. Trailing speech.");
  } finally {
    streaming.cleanup();
    await stopping;
  }
});

test("pipelined overlapping turns keep each item_id's own speech_started timestamp", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const finals = [];
  streaming.onFinalTranscript = (_text, startedAt) => finals.push(startedAt);

  // Turn 1 starts at t=1000, commits as item_1; Turn 2 starts at t=3000 BEFORE item_1 finishes.
  t.mock.timers.setTime(1000);
  streaming.handleMessage(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
  streaming.handleMessage(
    JSON.stringify({ type: "input_audio_buffer.committed", item_id: "item_1" })
  );

  t.mock.timers.setTime(3000);
  streaming.handleMessage(
    JSON.stringify({ type: "input_audio_buffer.speech_started", item_id: "item_2" })
  );
  streaming.handleMessage(
    JSON.stringify({ type: "input_audio_buffer.committed", item_id: "item_2" })
  );

  // Even when item_2 finishes at t=5000 BEFORE item_1 at t=6000, each keeps its exact start time.
  t.mock.timers.setTime(5000);
  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_2",
      transcript: "Second.",
    })
  );
  t.mock.timers.setTime(6000);
  streaming.handleMessage(
    JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_1",
      transcript: "First.",
    })
  );

  assert.deepEqual(finals, [3000, 1000]);
  streaming.cleanup();
});

test("pipelined turns resolve item_id audio_start_ms and audio_end_ms across capture gaps without clobbering timestamps", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });

  const finals = [];
  streaming.onFinalTranscript = (text, startTs, endTs) => finals.push({ text, startTs, endTs });

  // 2 seconds of audio at t = 10_000 (96_000 bytes at 24 kHz PCM16), then a 60 s WASAPI silence gap,
  // then 4 seconds of audio resumed at t = 72_000.
  streaming.sendAudio(Buffer.alloc(96000, 1), 10000);
  streaming.sendAudio(Buffer.alloc(192000, 1), 72000);

  const emit = (event) => socket.emit("message", JSON.stringify(event));
  // Turn A: 500..1800 ms (before the gap -> 10_500..11_800).
  emit({ type: "input_audio_buffer.speech_started", item_id: "turn_a", audio_start_ms: 500 });
  emit({ type: "input_audio_buffer.speech_stopped", item_id: "turn_a", audio_end_ms: 1800 });
  emit({ type: "input_audio_buffer.committed", item_id: "turn_a" });

  // Turn B starts after the 60 s gap (audio offset 2500..4200 ms -> wall clock 72_500..74_200)
  // BEFORE Turn A's transcription completes!
  emit({ type: "input_audio_buffer.speech_started", item_id: "turn_b", audio_start_ms: 2500 });
  emit({ type: "input_audio_buffer.speech_stopped", item_id: "turn_b", audio_end_ms: 4200 });
  emit({ type: "input_audio_buffer.committed", item_id: "turn_b" });

  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn_a",
    transcript: "Before gap.",
  });
  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn_b",
    transcript: "After gap.",
  });

  assert.deepEqual(finals, [
    { text: "Before gap.", startTs: 10500, endTs: 11800 },
    { text: "Before gap. After gap.", startTs: 72500, endTs: 74200 },
  ]);
  streaming.cleanup();
});

test("disconnect skips manual commit on pure trailing silence while still awaiting pending VAD turns", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;

  // Case 1: Whole session only streamed silent/muted PCM -> zero manual commits.
  const silentSession = new OpenAIRealtimeStreaming();
  const silentSocket = makeFakeSocket(WS.CONNECTING);
  await connectByok(silentSession, silentSocket, { model: "gpt-4o-mini-transcribe" });
  silentSession.sendAudio(Buffer.alloc(9600, 0));
  await silentSession.disconnect();
  assert.equal(sentEvents(silentSocket, "input_audio_buffer.commit").length, 0);

  // Case 2: VAD committed a real turn (still transcribing), followed only by silent PCM before stop.
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));

  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.speech_started", item_id: "turn_1", audio_start_ms: 0 });
  emit({ type: "input_audio_buffer.speech_stopped", item_id: "turn_1", audio_end_ms: 100 });
  emit({ type: "input_audio_buffer.committed", item_id: "turn_1" });

  // Trailing muted/silent audio arrives after the VAD commit.
  streaming.sendAudio(Buffer.alloc(9600, 0));

  const stopping = streaming.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    sentEvents(socket, "input_audio_buffer.commit").length,
    0,
    "must not force-commit pure trailing silence"
  );
  assert.equal(socket.readyState, WS.OPEN, "still waits for the pending VAD transcription");

  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn_1",
    transcript: "Clean speech.",
  });
  assert.equal((await stopping).text, "Clean speech.");
});

test("disconnect commits a word sent after the server's cut but before its committed event", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));

  // 100 ms of speech, then a word that leaves before the first turn's events come back.
  streaming.sendAudio(Buffer.alloc(4800, 1));
  streaming.sendAudio(Buffer.alloc(9600, 0));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.speech_started", item_id: "turn_1", audio_start_ms: 0 });
  emit({ type: "input_audio_buffer.speech_stopped", item_id: "turn_1", audio_end_ms: 100 });
  emit({ type: "input_audio_buffer.committed", item_id: "turn_1" });

  const stopping = streaming.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);
  } finally {
    streaming.cleanup();
    await stopping;
  }
});

test("disconnect does not settle early on an in-flight server-VAD committed event before its own stop commit is acked", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  await connectByok(streaming, socket, { model: "gpt-4o-mini-transcribe" });
  const emit = (event) => socket.emit("message", JSON.stringify(event));

  // Turn 1 stopped by VAD, plus a trailing word still uncommitted; server-VAD committed is still in flight.
  streaming.sendAudio(Buffer.alloc(4800, 1));
  streaming.sendAudio(Buffer.alloc(9600, 0));
  streaming.sendAudio(Buffer.alloc(4800, 1));
  emit({ type: "input_audio_buffer.speech_started", item_id: "turn_1", audio_start_ms: 0 });
  emit({ type: "input_audio_buffer.speech_stopped", item_id: "turn_1", audio_end_ms: 100 });

  let settled = false;
  const stopping = streaming.disconnect().then((res) => {
    settled = true;
    return res;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentEvents(socket, "input_audio_buffer.commit").length, 1);

  // In-flight VAD turn_1 commits and completes before our manual stop commit is acknowledged.
  emit({ type: "input_audio_buffer.committed", item_id: "turn_1" });
  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn_1",
    transcript: "First.",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "disconnect must still wait for the manual stop commit");

  emit({ type: "input_audio_buffer.committed", item_id: "turn_2" });
  emit({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn_2",
    transcript: "Trailing.",
  });
  assert.equal((await stopping).text, "First. Trailing.");
});

test("forwards mean token logprob, sends optional BYOK logprobs/prompt, and prunes old conversation items", async () => {
  const OpenAIRealtimeStreaming = (await load()).default;
  const streaming = new OpenAIRealtimeStreaming();
  const socket = makeFakeSocket(WS.CONNECTING);
  const finals = [];
  streaming.onFinalTranscript = (text, start, end, meta) => finals.push({ text, start, end, meta });

  await connectByok(streaming, socket, {
    model: "gpt-4o-mini-transcribe",
    includeLogprobs: true,
    enableContextPruning: true,
    prompt: "OpenWhispr, Gizmo Labs",
  });

  const [update] = sentEvents(socket, "session.update");
  assert.deepEqual(update.session.include, ["item.input_audio_transcription.logprobs"]);
  assert.equal(update.session.audio.input.transcription.prompt, "OpenWhispr, Gizmo Labs");

  const emit = (event) => socket.emit("message", JSON.stringify(event));
  for (let i = 1; i <= 5; i++) {
    emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: `item_${i}`,
      transcript: `Turn ${i}.`,
      logprobs: [{ logprob: -0.2 }, { logprob: -0.4 }],
    });
  }

  assert.equal(finals.length, 5);
  assert.ok(Math.abs(finals[0].meta.avgLogprob - -0.3) < 1e-6);

  // Keeping the last 3 turns deletes item_1 and item_2.
  const deletes = sentEvents(socket, "conversation.item.delete").map((e) => e.item_id);
  assert.deepEqual(deletes, ["item_1", "item_2"]);

  // Benign item_delete_invalid_item_id error does not trigger onError.
  let errorCalled = false;
  streaming.onError = () => {
    errorCalled = true;
  };
  emit({
    type: "error",
    error: { code: "item_delete_invalid_item_id", message: "Item not found" },
  });
  assert.equal(errorCalled, false);
  streaming.cleanup();
});

test("characterization: disconnect commit timeout scales with audio sent and caps at 30s", async () => {
  const { disconnectCommitTimeoutMs } = await load();
  const TWO_BYTES_PER_MS = 48;
  assert.equal(disconnectCommitTimeoutMs(0), 3000);
  // 10 s of audio (48000 B/s): 3 s base + 1 s of scaling.
  assert.equal(disconnectCommitTimeoutMs(10 * 48000), 4000);
  // Default byte rate is 24 kHz mono PCM16.
  assert.equal(disconnectCommitTimeoutMs(1000), 3000 + (1000 / TWO_BYTES_PER_MS) * 0.1);
  // Cap matches the Hosted STT route's MAX_FINAL_WAIT_MS.
  assert.equal(disconnectCommitTimeoutMs(10 * 3600 * 48000), 30000);
});
