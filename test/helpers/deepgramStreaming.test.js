const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocketServer } = require("ws");

const DeepgramStreaming = require("../../src/helpers/deepgramStreaming");

// Loopback Deepgram that provides request IDs immediately for the reuse tests.
async function withMetadataServer(run) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const connections = [];
  const authHeaders = [];
  server.on("connection", (socket, request) => {
    connections.push(request.url);
    authHeaders.push(request.headers.authorization);
    socket.send(JSON.stringify({ type: "Metadata", request_id: `req-${connections.length}` }));
  });

  try {
    await run(`ws://127.0.0.1:${server.address().port}`, connections, authHeaders);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a warm connection is reused only within the same credential mode", async () => {
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.warmup({ token: "managed-token", mode: "openwhispr" });
      assert.equal(streaming.getCachedToken(), "managed-token");

      // The main-process singleton serves BYOK and managed dictation alike: a
      // BYOK session must neither ride the managed socket nor see its token.
      await streaming.connect({ token: "byok-key", mode: "byok" });

      assert.equal(connections.length, 2, "the managed warm socket was not reused");
      assert.equal(streaming.hasWarmConnection(), false);
      assert.equal(streaming.getCachedToken(), null, "the managed token was dropped");
      assert.equal(streaming.mode, "byok");
      assert.equal(
        streaming.connectionOptions.mode,
        "byok",
        "a liveness reconnect must stay in the session's mode"
      );
    } finally {
      streaming.cleanupAll();
    }
  });

  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.warmup({ token: "managed-token", mode: "openwhispr" });
      await streaming.connect({ token: "managed-token", mode: "openwhispr" });

      assert.equal(connections.length, 1, "same-mode start rides the warm socket");
      assert.equal(streaming.isConnected, true);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("a cold socket connects without server messages and survives slow capture setup", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let keepAliveCount = 0;
  let idleTimeout;
  server.on("connection", (socket) => {
    const resetIdleTimeout = () => {
      clearTimeout(idleTimeout);
      idleTimeout = setTimeout(() => socket.close(1011, "net0001"), 10000);
    };
    resetIdleTimeout();
    socket.on("close", () => clearTimeout(idleTimeout));
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        resetIdleTimeout();
        socket.send(JSON.stringify({ type: "Metadata", request_id: "cold-session" }));
        socket.send(
          JSON.stringify({
            type: "Results",
            is_final: true,
            start: 0,
            channel: { alternatives: [{ transcript: "Meeting started." }] },
          })
        );
      } else if (JSON.parse(data.toString()).type === "KeepAlive") {
        keepAliveCount++;
        resetIdleTimeout();
      }
    });
  });

  const streaming = new DeepgramStreaming();
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
  let connectTimeout;
  let transcriptTimeout;
  try {
    await Promise.race([
      streaming.connect({ token: "byok-key", mode: "byok", sampleRate: 24000 }),
      new Promise((_, reject) => {
        connectTimeout = setTimeout(
          () => reject(new Error("connect() waited for a server message before allowing audio")),
          2000
        );
      }),
    ]);
    clearTimeout(connectTimeout);
    assert.equal(streaming.isConnected, true);

    // Capture setup can exceed Deepgram's ten-second idle window.
    await delay(13000);
    assert.equal(streaming.isConnected, true, "the idle socket must survive capture setup");
    assert.ok(keepAliveCount >= 3, "keep-alive must repeat before any audio is sent");

    const transcript = new Promise((resolve, reject) => {
      streaming.onFinalTranscript = (text, startedAt) => resolve({ text, startedAt });
      transcriptTimeout = setTimeout(() => reject(new Error("No transcript received")), 2000);
    });
    const beforeAudio = Date.now();
    assert.equal(streaming.sendAudio(Buffer.alloc(4800)), true);
    const afterAudio = Date.now();
    const result = await transcript;
    assert.equal(result.text, "Meeting started.");
    assert.ok(
      result.startedAt >= beforeAudio && result.startedAt <= afterAudio,
      "transcript time must start with audio, not the socket opening thirteen seconds earlier"
    );
    assert.equal(streaming.sessionId, "cold-session");
  } finally {
    clearTimeout(connectTimeout);
    clearTimeout(transcriptTimeout);
    clearTimeout(idleTimeout);
    streaming.cleanupAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a cold socket rejects an unauthorized handshake without becoming connected", async () => {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (_info, done) => done(false, 401, "Unauthorized"),
  });
  await once(server, "listening");
  const streaming = new DeepgramStreaming();
  streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(streaming.connect({ token: "invalid-key", mode: "byok" }), /401/);
    assert.equal(streaming.isConnected, false);
    assert.equal(streaming.keepAliveInterval, null);
  } finally {
    streaming.cleanupAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

// Keeps the real query string (language, keyterms) while dialing the loopback server.
function dialLoopback(streaming, url) {
  const buildRealUrl = streaming.buildWebSocketUrl.bind(streaming);
  streaming.buildWebSocketUrl = (options) =>
    buildRealUrl(options).replace("wss://api.deepgram.com/v1/listen", url);
}

test("live BYOK models keep their selection across warm sockets and reconnects", async (t) => {
  const store = require("../../src/models/registryData.js");
  const old = store.getRegistrySnapshot();
  const next = structuredClone(old.data);
  next.transcriptionProviders
    .find((p) => p.id === "deepgram")
    .models.push({
      id: "registry-deepgram-new",
      name: "New compatible model",
      description: "Fixture",
      streaming: true,
    });
  t.after(() =>
    store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 5 })
  );
  store.replaceRegistryData({ data: next, manifestVersion: old.manifestVersion + 1 });
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);
    try {
      await streaming.warmup({ token: "byok-key", mode: "byok", model: "nova-3", language: "en" });
      await streaming.connect({
        token: "byok-key",
        mode: "byok",
        model: "registry-deepgram-new",
        language: "en",
      });
      assert.equal(connections.length, 2, "a different model cannot reuse the warm socket");
      assert.match(connections[1], /model=registry-deepgram-new/);
      assert.equal(streaming.currentModel, "registry-deepgram-new");
      assert.equal(streaming.connectionOptions.model, "registry-deepgram-new");
      // A catalog update mid-session must not switch a liveness reconnect's model.
      store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 3 });
      const reconnect = structuredClone(streaming.connectionOptions);
      assert.equal(
        new URL(streaming.buildWebSocketUrl(reconnect)).searchParams.get("model"),
        "registry-deepgram-new"
      );
      store.replaceRegistryData({ data: next, manifestVersion: old.manifestVersion + 4 });
    } finally {
      streaming.cleanupAll();
    }
  });
  const streaming = new DeepgramStreaming();
  const modelFor = (options) =>
    new URL(streaming.buildWebSocketUrl(options)).searchParams.get("model");
  assert.equal(modelFor({ mode: "byok", model: "nova-3", language: "zh" }), "nova-2");
  assert.equal(
    modelFor({ mode: "byok", model: "registry-deepgram-new", language: "zh" }),
    "registry-deepgram-new"
  );
  assert.equal(
    modelFor({ mode: "openwhispr", model: "registry-deepgram-new", language: "en" }),
    "nova-3"
  );
  assert.equal(
    modelFor({ mode: "byok", model: "another-provider-model", language: "en" }),
    "nova-3"
  );
});

test("a warm connection opened for another language is not reused", async () => {
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);

    try {
      // Dictation warms on the UI language: warmupStreamingConnection() runs at
      // startup and after each transcription, before setTranslationRequested()
      // can say a translation wants the source language instead. The URL pins
      // that language — and with it nova-3 vs nova-2 — for the whole session.
      await streaming.warmup({ token: "byok-key", mode: "byok", language: "en" });
      await streaming.connect({ token: "byok-key", mode: "byok", language: "fr" });

      assert.equal(connections.length, 2, "the English warm socket was reused for French");
      assert.match(connections[0], /language=en/);
      assert.match(connections[1], /language=fr/);
    } finally {
      streaming.cleanupAll();
    }
  });

  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);

    try {
      const options = { token: "byok-key", mode: "byok", language: "en" };
      await streaming.warmup(options);
      await streaming.connect(options);

      assert.equal(connections.length, 1, "same language rides the warm socket");
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("a warm connection opened for other keyterms is not reused", async () => {
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok", keyterms: ["Whispr"] });
      await streaming.connect({ token: "byok-key", mode: "byok", keyterms: ["Whispr", "Qdrant"] });

      assert.equal(connections.length, 2, "a dictionary edit must reach the socket");
      assert.match(connections[1], /keyterm=Qdrant/);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("auto or no language asks Nova-3 for multilingual mode, not Deepgram's English default", () => {
  const streaming = new DeepgramStreaming();
  for (const language of ["auto", undefined]) {
    const params = new URL(streaming.buildWebSocketUrl({ token: "t", language })).searchParams;
    assert.equal(params.get("language"), "multi");
    assert.equal(params.get("model"), "nova-3");
  }
});

test("an explicit language is sent as is", () => {
  const streaming = new DeepgramStreaming();
  const params = new URL(streaming.buildWebSocketUrl({ token: "t", language: "bg" })).searchParams;
  assert.equal(params.get("language"), "bg");
  assert.equal(params.get("model"), "nova-3");
});

test("a warm connection is reused when the two option sets build the same URL", async () => {
  // buildWebSocketUrl folds "auto" into multi and skips empty keyterms, so
  // the guard has to fold them the same way — otherwise every dictation cold
  // starts and the warm socket stops buying anything.
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok", language: "auto" });
      await streaming.connect({ token: "byok-key", mode: "byok", keyterms: [] });

      assert.equal(connections.length, 1, "an identical URL must ride the warm socket");
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("adopting a different mode before a warmup drops the other mode's token", async () => {
  await withMetadataServer(async (url) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok" });
      // ipcHandlers adopts the incoming mode before consulting the token cache
      // for a managed start, so the BYOK key can never be replayed as a token.
      streaming.adoptMode({ mode: "openwhispr" });

      assert.equal(streaming.getCachedToken(), null);
      assert.equal(streaming.hasWarmConnection(), false);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("a BYOK key authenticates under Deepgram's Token scheme", async () => {
  await withMetadataServer(async (url, connections, authHeaders) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.connect({ token: "byok-key", mode: "byok" });

      assert.deepEqual(authHeaders, ["Token byok-key"]);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("a managed grant token authenticates under the Bearer scheme", async () => {
  await withMetadataServer(async (url, connections, authHeaders) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.connect({ token: "grant-token", mode: "openwhispr" });

      assert.deepEqual(authHeaders, ["Bearer grant-token"]);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("warmup presents the same scheme the session will connect with", async () => {
  await withMetadataServer(async (url, connections, authHeaders) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok" });

      assert.deepEqual(authHeaders, ["Token byok-key"]);
    } finally {
      streaming.cleanupAll();
    }
  });
});

// Runs `schedule` with setTimeout stubbed out and hands back its callback, so a
// timer-gated branch can be exercised at once. Scoped to the one synchronous
// call: mocking setTimeout for any longer deadlocks the ws server's teardown.
function captureScheduledCallback(schedule) {
  const realSetTimeout = global.setTimeout;
  let scheduled = null;
  global.setTimeout = (callback) => {
    scheduled = callback;
    return { unref() {} };
  };
  try {
    schedule();
  } finally {
    global.setTimeout = realSetTimeout;
  }
  assert.ok(scheduled, "nothing was scheduled");
  return scheduled;
}

test("a re-warm whose options were dropped does not re-authenticate as managed", async () => {
  await withMetadataServer(async (url, connections, authHeaders) => {
    const streaming = new DeepgramStreaming();
    streaming.buildWebSocketUrl = () => url;

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok" });
      assert.deepEqual(authHeaders, ["Token byok-key"]);

      const rewarm = captureScheduledCallback(() => streaming.scheduleRewarm());
      // cleanupWarmConnection() drops the saved options without cancelling the
      // timer, and the cached token outlives them — so the re-warm still has a
      // credential to present, just no longer any record of which kind it is.
      streaming.cleanupWarmConnection();
      await rewarm();

      assert.equal(streaming.mode, "byok", "the re-warm renegotiated the credential mode");
      assert.equal(streaming.warmConnection, null, "a socket was opened without a known mode");
    } finally {
      streaming.cleanupAll();
    }
  });
});

// Its only consumer is the weekly canary, not PR CI: without this, deleting the
// export stays green for a week.
test("the authorization scheme is exported for the canary to reuse", () => {
  assert.equal(DeepgramStreaming.authorizationHeader("byok", "k"), "Token k");
  assert.equal(DeepgramStreaming.authorizationHeader("openwhispr", "k"), "Bearer k");
});

test("multilingual mode is only asked of the model known to have it", async () => {
  const store = await import("../../src/models/registryData.js");
  const seed = require("../../src/models/modelRegistryData.json");
  const data = structuredClone(seed);
  const deepgram = data.transcriptionProviders.find((provider) => provider.id === "deepgram");
  deepgram.models.push({ ...deepgram.models[0], id: "nova-9", streaming: true });
  store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  const streaming = new DeepgramStreaming();
  const params = (options) =>
    new URL(streaming.buildWebSocketUrl({ mode: "byok", ...options })).searchParams;

  assert.equal(params({ model: "nova-9", language: "auto" }).get("model"), "nova-9");
  assert.equal(params({ model: "nova-9", language: "auto" }).has("language"), false);
  assert.equal(params({ model: "nova-9", language: "de" }).get("language"), "de");
  assert.equal(params({ model: "nova-3", language: "auto" }).get("language"), "multi");
});

test("a warm socket is compared by the model it actually opened on", async () => {
  const store = await import("../../src/models/registryData.js");
  const seed = require("../../src/models/modelRegistryData.json");
  const withModel = (id) => {
    const data = structuredClone(seed);
    const deepgram = data.transcriptionProviders.find((provider) => provider.id === "deepgram");
    if (id) deepgram.models.push({ ...deepgram.models[0], id, streaming: true });
    store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  };
  const options = { token: "key", mode: "byok", model: "nova-late" };

  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);
    try {
      withModel(null);
      await streaming.warmup(options);
      assert.equal(connections.length, 1);
      // The catalog learns the model after the socket opened on the default.
      withModel("nova-late");
      await streaming.connect(options);
      assert.equal(connections.length, 2, "riding it would transcribe on the wrong model");
    } finally {
      await streaming.disconnect?.();
      streaming.cleanupAll?.();
    }
  });
});

test("deepgram warm proactive refresh keeps the original idle deadline and stops once expired", async () => {
  await withMetadataServer(async (url, connections) => {
    const streaming = new DeepgramStreaming({ warmIdleTimeoutMs: 5000 });
    dialLoopback(streaming, url);
    let refreshes = 0;
    streaming.setTokenRefreshFn(async () => {
      refreshes += 1;
      return `refreshed-${refreshes}`;
    });

    try {
      await streaming.warmup({ token: "byok-key", mode: "byok", idleTimeoutMs: 120 });
      const originalDeadline = streaming._warmIdle.expiresAt;
      assert.ok(originalDeadline > Date.now());

      const proactiveCallback = captureScheduledCallback(() =>
        streaming.scheduleProactiveRefresh()
      );
      await proactiveCallback();
      // Give the rotated warmup socket a tick to open.
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(refreshes, 1);
      assert.equal(connections.length, 2);
      assert.equal(streaming._warmIdle.expiresAt, originalDeadline);
      assert.equal(streaming.warmIdleTimeoutMs, 5000);

      // After the original deadline passes, the rotated socket idles out without re-warming.
      await new Promise((resolve) => setTimeout(resolve, 130));
      assert.equal(streaming.hasWarmConnection(), false);
      assert.equal(streaming.proactiveRefreshTimer, null);
      assert.equal(streaming.rewarmTimer, null);
      assert.equal(connections.length, 2);
    } finally {
      streaming.cleanupAll();
    }
  });
});

test("KeepAlive stays active and resumes during >3s idle gaps after audio has been sent", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const streaming = new DeepgramStreaming();
  const sent = [];
  const socket = {
    readyState: 1,
    send: (data) => sent.push(data),
    close() {},
  };
  streaming.ws = socket;
  streaming.isConnected = true;
  streaming.startKeepAlive(socket);

  // Send audio at t=0: KeepAlive interval must stay armed, not be destroyed.
  assert.equal(streaming.sendAudio(Buffer.alloc(4800)), true);
  assert.notEqual(streaming.keepAliveInterval, null);

  // Keep sending audio every 1s for 3s -> no redundant KeepAlive sent while audio flows.
  t.mock.timers.tick(1000);
  streaming.sendAudio(Buffer.alloc(4800));
  t.mock.timers.tick(1000);
  streaming.sendAudio(Buffer.alloc(4800));
  t.mock.timers.tick(1000);
  const keepAlivesDuringAudio = sent.filter(
    (msg) => typeof msg === "string" && msg.includes("KeepAlive")
  );
  assert.equal(keepAlivesDuringAudio.length, 0);

  // Now go idle for 6 seconds (e.g., mic muted / silent meeting pause) -> KeepAlive fires.
  t.mock.timers.tick(6000);
  const keepAlivesAfterIdle = sent.filter(
    (msg) => typeof msg === "string" && msg.includes("KeepAlive")
  );
  assert.ok(keepAlivesAfterIdle.length >= 1, "KeepAlive must resume during idle audio gaps");

  streaming.cleanupAll();
});

test("Deepgram cold-start buffer scales to 3 seconds at 24 kHz meeting sample rate", () => {
  const streaming = new DeepgramStreaming();
  streaming.sessionSampleRate = 24000;
  streaming.ws = { readyState: 0 /* CONNECTING */ };

  // 3 seconds @ 24 kHz 16-bit PCM = 144,000 bytes (3 chunks of 48,000 B buffered, 4th dropped).
  for (let i = 0; i < 4; i += 1) {
    streaming.sendAudio(Buffer.alloc(48000));
  }
  assert.equal(streaming.coldStartBuffer.length, 3);
  assert.equal(streaming.coldStartBufferSize, 144000);
});

test("DeepgramStreaming preserves replayTimestamps across reconnect and anchors Results to captureClock.firstSampleAt", async () => {
  await withMetadataServer(async (url) => {
    const streaming = new DeepgramStreaming();
    dialLoopback(streaming, url);
    const finals = [];
    streaming.onFinalTranscript = (text, startedAt) => finals.push({ text, startedAt });

    try {
      const replayChunks = [Buffer.alloc(32000), Buffer.alloc(32000)]; // 2 x 1s at 16 kHz
      const replayTimestamps = [200_000, 205_000]; // 4s silence gap between chunks
      await streaming.connect({
        token: "byok-key",
        mode: "byok",
        sampleRate: 16000,
        replayBuffer: replayChunks,
        replayTimestamps,
        forceNew: true,
      });

      // Trigger flush of coldStartBuffer with a live chunk at 206_000
      streaming.sendAudio(Buffer.alloc(32000), 206_000);
      // Force a drifted sessionStartedAt to confirm handleMessage anchors to captureClock.firstSampleAt (200_000)
      streaming.sessionStartedAt = 190_000;
      streaming.handleMessage(
        JSON.stringify({
          type: "Results",
          is_final: true,
          start: 1.5, // 500ms into second chunk (captured at 205_000 -> 205_500)
          channel: { alternatives: [{ transcript: "After gap" }] },
        })
      );

      assert.equal(finals.length, 1);
      assert.equal(finals[0].text, "After gap");
      assert.equal(finals[0].startedAt, 205_500);
    } finally {
      streaming.cleanupAll();
    }
  });
});
