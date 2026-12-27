const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const LlamaServerManager = require("../../src/helpers/llamaServer.js");
const {
  createLocalModelPolicyGate,
  runLocalModelOperation,
} = require("../../src/helpers/localModelPolicyGate");
const { managedPolicy } = require("./harness/policyFixtures");

// A manager whose spawn is stubbed at the _doStart boundary, recording the
// options each start was asked for.
function makeManager() {
  const manager = new LlamaServerManager();
  const starts = [];
  manager._doStart = async (modelPath, options = {}) => {
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.draftModelPath = options.draftModelPath || null;
    starts.push({ modelPath, contextSize: options.contextSize });
  };
  return { manager, starts };
}

// --- grow-only restart ---------------------------------------------------
//
// Before #2142 the context was a single constant, so start() could ignore
// options entirely once a server was ready. Now that the context varies per
// request, it has to restart to grow — but only to grow, or a long note
// followed by a short dictation would restart the server twice.

test("a larger context restarts the server", async () => {
  const { manager, starts } = makeManager();

  await manager.start("/models/main.gguf", { contextSize: 16384 });
  assert.equal(starts.length, 1);

  await manager.start("/models/main.gguf", { contextSize: 32768 });
  assert.equal(starts.length, 2);
  assert.equal(manager.contextSize, 32768);
});

test("an equal or smaller context reuses the running server", async () => {
  const { manager, starts } = makeManager();

  await manager.start("/models/main.gguf", { contextSize: 32768 });
  assert.equal(starts.length, 1);

  // Exactly the same → no restart.
  await manager.start("/models/main.gguf", { contextSize: 32768 });
  assert.equal(starts.length, 1);

  // Smaller → no restart, and the larger window is kept. This is what stops a
  // short dictation right after a long note from costing a second restart.
  await manager.start("/models/main.gguf", { contextSize: 16384 });
  assert.equal(starts.length, 1);
  assert.equal(manager.contextSize, 32768);
});

test("growing the context still restarts when the drafter is unchanged", async () => {
  const { manager, starts } = makeManager();

  await manager.start("/models/main.gguf", { contextSize: 16384, draftModelPath: "/d.gguf" });
  await manager.start("/models/main.gguf", { contextSize: 65536, draftModelPath: "/d.gguf" });

  assert.equal(starts.length, 2);
  assert.equal(manager.contextSize, 65536);
});

test("a context grown for one model does not carry over to another", async () => {
  const { manager, starts } = makeManager();

  await manager.start("/models/big.gguf", { contextSize: 65536 });
  await manager.start("/models/other.gguf", { contextSize: 16384 });

  assert.equal(starts.length, 2);
  assert.equal(manager.contextSize, 16384, "the new model starts at its own size");
});

test("stopping the server forgets the grown context", async () => {
  const { manager } = makeManager();
  manager._killCurrentProcess = async () => {};
  manager.process = {};

  await manager.start("/models/main.gguf", { contextSize: 65536 });
  assert.equal(manager.contextSize, 65536);

  await manager.stop();
  assert.equal(manager.contextSize, null);
});

test("a server that died is started again for the same model", async () => {
  const { manager, starts } = makeManager();

  await manager.start("/models/main.gguf", { contextSize: 16384 });
  // What the process close handler leaves behind: the model and context
  // outlive a crash, so only `ready` says the server is gone.
  manager.ready = false;
  manager.process = null;

  await manager.start("/models/main.gguf", { contextSize: 16384 });
  assert.equal(starts.length, 2);
});

// --- concurrent starts ---------------------------------------------------
//
// The server is shared between scopes, so cleanup and the Voice Assistant can
// ask for different models at once. Callers record the model they asked for
// as loaded once start() resolves, so a start must never resolve on a startup
// that does not give it what it asked for — the renderer would then be handed
// model A's port for a model B request.

// Like makeManager(), but each start stays in flight until released, and a
// started server leaves a live process behind, so the next start has to await
// stop() before it spawns.
function makeGatedManager() {
  const { manager, starts } = makeManager();
  const stubStart = manager._doStart;
  const gates = [];
  // These tests are about the queue, not about what a running server is doing.
  manager._isBusy = async () => false;
  manager._doStart = async (modelPath, options) => {
    await new Promise((resolve, reject) => {
      gates.push({ resolve, reject });
    });
    await stubStart(modelPath, options);
    manager.process = { exitCode: 0, once: (event, callback) => callback() };
  };
  const release = async (index, error) => {
    // Let start() reach _doStart before settling it.
    for (let attempt = 0; !gates[index]; attempt++) {
      assert.ok(attempt < 50, `start #${index + 1} never reached _doStart`);
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (error) gates[index].reject(error);
    else gates[index].resolve();
  };
  const tick = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { manager, starts, release, spawned: () => gates.length, tick };
}

for (const [label, modelPath, options] of [
  ["another model", "/models/assistant.gguf", { contextSize: 16384 }],
  ["a larger context", "/models/cleanup.gguf", { contextSize: 32768 }],
  ["another drafter", "/models/cleanup.gguf", { draftModelPath: "/d.gguf" }],
]) {
  test(`a cold start rejects a concurrent request for ${label} without replacing its server`, async () => {
    const { manager, release, spawned, tick } = makeGatedManager();
    const first = manager.start("/models/cleanup.gguf", { contextSize: 16384 });
    const second = manager.start(modelPath, { ...options, busyWaitMs: 0 });
    const rejected = assert.rejects(second, { code: "LOCAL_MODEL_BUSY" });
    await tick();
    assert.equal(spawned(), 1);

    await release(0);
    await first;
    await rejected;

    assert.equal(spawned(), 1, "the first caller keeps the server it just started");
    assert.equal(manager.modelPath, "/models/cleanup.gguf");
    assert.equal(manager.contextSize, 16384);
    assert.equal(manager.draftModelPath, null);
  });
}

test("a start for another model still runs when the in-flight start fails", async () => {
  const { manager, starts, release } = makeGatedManager();
  const first = manager.start("/models/cleanup.gguf");
  const second = manager.start("/models/assistant.gguf");
  const firstRejected = assert.rejects(first, /spawn failed/);

  await release(0, new Error("spawn failed"));
  await firstRejected;

  await release(1);
  await second;
  assert.deepEqual(
    starts.map((start) => start.modelPath),
    ["/models/assistant.gguf"]
  );
  assert.equal(manager.modelPath, "/models/assistant.gguf");
});

test("concurrent starts for the same model share one startup, and its failure", async () => {
  const { manager, release, spawned, tick } = makeGatedManager();
  const first = manager.start("/models/cleanup.gguf");
  const second = manager.start("/models/cleanup.gguf");
  const firstRejected = assert.rejects(first, /spawn failed/);
  const secondRejected = assert.rejects(second, /spawn failed/);

  await release(0, new Error("spawn failed"));
  await Promise.all([firstRejected, secondRejected]);
  await tick();
  assert.equal(spawned(), 1, "the joined start must not spawn a second time");
});

test("a start needing a smaller context joins a larger in-flight start", async () => {
  const { manager, release, spawned } = makeGatedManager();
  const large = manager.start("/models/main.gguf", { contextSize: 32768 });
  const small = manager.start("/models/main.gguf", { contextSize: 16384 });

  await release(0);
  await Promise.all([large, small]);
  assert.equal(spawned(), 1);
  assert.equal(manager.contextSize, 32768);
});

test("multiple incompatible waiters leave the first caller's server running", async () => {
  const { manager, starts, release, spawned } = makeGatedManager();
  const first = manager.start("/models/a.gguf");
  const secondRejected = assert.rejects(manager.start("/models/b.gguf", { busyWaitMs: 0 }), {
    code: "LOCAL_MODEL_BUSY",
  });
  const thirdRejected = assert.rejects(manager.start("/models/c.gguf", { busyWaitMs: 0 }), {
    code: "LOCAL_MODEL_BUSY",
  });

  await release(0);
  await Promise.all([first, secondRejected, thirdRejected]);
  assert.equal(spawned(), 1);
  assert.equal(starts.length, 1);
  assert.equal(manager.modelPath, "/models/a.gguf");
});

for (const cancelled of [false, true]) {
  test(`a stop during startup ${cancelled ? "can be cancelled" : "waits for the server to load"}`, async (t) => {
    const { manager, release, tick } = makeGatedManager();
    const stop = t.mock.method(manager, "stop", async () => {
      manager.process = null;
    });
    manager._requestJson = async () => [];
    const starting = manager.start("/models/assistant.gguf");
    const stopping = manager.stopWhenIdle();
    await tick();
    assert.equal(stop.mock.callCount(), 0, "shutdown waits for startup to finish");

    if (cancelled) manager.cancelDeferredStop();
    await release(0);
    await starting;
    assert.equal(await stopping, !cancelled);
    assert.equal(stop.mock.callCount(), cancelled ? 0 : 1);
  });
}

// --- spawn arguments -----------------------------------------------------

test("every GPU ladder rung inherits the requested context and cache bounds", async () => {
  const manager = new LlamaServerManager();
  const seen = [];
  manager._buildEnv = () => ({});
  manager._killCurrentProcess = async () => {};
  manager.findAvailablePort = async () => 8221;
  manager.draftModelPath = null;
  manager._startWithBinary = async (binary, args) => {
    seen.push(args);
    throw new Error("stub fail");
  };

  const baseArgs = manager._buildBaseArgs("/models/main.gguf", 8221, {
    contextSize: 32768,
    cacheRamMiB: 1024,
  });
  await assert.rejects(() =>
    manager._startWithGpuFallback({ vulkan: "/bin/vulkan", cpu: "/bin/cpu" }, baseArgs, {}, [])
  );

  assert.ok(seen.length >= 2, "expected the ladder to try more than one rung");
  for (const args of seen) {
    assert.equal(args[args.indexOf("--ctx-size") + 1], "32768");
    // llama-server defaults --cache-ram to 8192 MiB of host RAM on top of the
    // KV cache. Left unbounded it would undo the memory budget entirely.
    assert.equal(args[args.indexOf("--cache-ram") + 1], "1024");
  }
});

// --- context-overflow errors --------------------------------------------

test("a context overflow is reported as a typed error, not as llama.cpp JSON", async () => {
  const overflowBody = JSON.stringify({
    error: {
      code: 400,
      message: "request (20514 tokens) exceeds the available context size (16384 tokens)",
      type: "exceed_context_size_error",
      n_prompt_tokens: 20514,
      n_ctx: 16384,
    },
  });

  const server = http.createServer((req, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(overflowBody);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const manager = new LlamaServerManager();
  manager.ready = true;
  manager.process = {};
  manager.port = server.address().port;

  try {
    await assert.rejects(
      () => manager.inference([{ role: "user", content: "hi" }], {}),
      (error) => {
        assert.equal(error.code, "CONTEXT_TOO_LARGE");
        assert.equal(error.neededTokens, 20514);
        assert.equal(error.maxContextTokens, 16384);
        // The whole point: a customer must never be shown a JSON blob.
        assert.ok(!error.message.includes("{"), `raw JSON leaked: ${error.message}`);
        return true;
      }
    );
  } finally {
    manager.clearIdleTimer();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("other llama-server failures keep their existing shape", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("internal error");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const manager = new LlamaServerManager();
  manager.ready = true;
  manager.process = {};
  manager.port = server.address().port;

  try {
    await assert.rejects(
      () => manager.inference([{ role: "user", content: "hi" }], {}),
      (error) => {
        assert.equal(error.code, undefined);
        assert.match(error.message, /llama-server returned status 500/);
        return true;
      }
    );
  } finally {
    manager.clearIdleTimer();
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- measuring the running server ----------------------------------------
//
// The estimate only picks the size the server starts at. These two calls are
// what make the decision exact: /props reports the window actually in force
// (which can differ from what we asked for), and /apply-template + /tokenize
// price the real prompt, chat template and all.

function withStubServer(routes) {
  // A Map rather than indexing the object: req.url is request-controlled, so a
  // plain lookup answers /toString or /constructor with an inherited
  // Object.prototype method and then calls it.
  const routeTable = new Map(Object.entries(routes));
  return async (run) => {
    const server = http.createServer((req, res) => {
      const handler = routeTable.get(req.url);
      if (typeof handler !== "function") {
        res.writeHead(404).end();
        return;
      }
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const { status = 200, payload } = handler(body);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const manager = new LlamaServerManager();
    manager.ready = true;
    manager.process = {};
    manager.port = server.address().port;
    try {
      await run(manager);
    } finally {
      manager.clearIdleTimer();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

test("stopWhenIdle waits for an answer in progress before it stops the server", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = new LlamaServerManager();
  manager.process = { exitCode: 0, once: (event, callback) => callback() };
  const replies = [[{ is_processing: true }], [{ is_processing: false }]];
  let stops = 0;
  manager._requestJson = async () => replies.shift();
  manager.stop = async () => {
    stops += 1;
    manager.process = null;
  };

  const stopped = manager.stopWhenIdle();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 0, "the answer keeps running");

  t.mock.timers.tick(5000);
  assert.equal(await stopped, true);
  assert.equal(stops, 1);
});

for (const cancelOnReuse of [true, false]) {
  test(`stopWhenIdle leaves a replacement server alone (cancelOnReuse: ${cancelOnReuse})`, async () => {
    const manager = new LlamaServerManager();
    manager.process = { exitCode: 0 };
    let stops = 0;
    manager.stop = async () => {
      stops += 1;
    };
    manager._requestJson = async () => {
      manager.process = { exitCode: 0 };
      return [];
    };

    assert.equal(await manager.stopWhenIdle({ cancelOnReuse }), false);
    assert.equal(stops, 0);
    assert.equal(
      await new LlamaServerManager().stopWhenIdle(),
      true,
      "no server, cleanup completes"
    );
  });
}

// --- a restart never cuts off an answer ------------------------------------
//
// Streaming chat talks to the port directly, so only the server knows an answer
// is being generated. Every restart (another model, a bigger window) goes through
// the same wait, with a deadline the caller picks.

const BUSY = [{ is_processing: false }, { is_processing: true }];
const IDLE = [{ is_processing: false }, { is_processing: false }];

// A manager already serving /models/running.gguf, with /slots stubbed and
// stops recorded. replyFor decides what each /slots read answers.
function makeRunningManager(replyFor) {
  const { manager, starts } = makeManager();
  const doStart = manager._doStart;
  manager._doStart = async (modelPath, options) => {
    await doStart(modelPath, options);
    manager.process = { pid: starts.length };
  };
  manager.process = { pid: 0 };
  manager.ready = true;
  manager.port = 1;
  manager.modelPath = "/models/running.gguf";
  manager.draftModelPath = null;
  manager.contextSize = 4096;
  const stops = [];
  manager.stop = async () => {
    stops.push(manager.modelPath);
    manager.process = null;
    manager.ready = false;
    manager.modelPath = null;
    manager.contextSize = null;
  };
  manager._requestJson = async () => replyFor();
  return { manager, starts, stops };
}

const isModelBusy = (error) => error.code === "LOCAL_MODEL_BUSY";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a start for another model waits for the answer to finish before stopping the server", async () => {
  let answering = true;
  const { manager, starts, stops } = makeRunningManager(() => (answering ? BUSY : IDLE));

  const swap = manager.start("/models/other.gguf", { busyWaitMs: 5000 });
  await pause(300);
  assert.deepEqual(stops, [], "the answer keeps its server");
  assert.equal(starts.length, 0);

  answering = false;
  await swap;
  assert.deepEqual(stops, ["/models/running.gguf"]);
  assert.equal(starts[0].modelPath, "/models/other.gguf");
  manager.clearIdleTimer();
});

test("a start that runs out of time is refused and leaves the answer running", async () => {
  const { manager, starts, stops } = makeRunningManager(() => BUSY);

  const started = Date.now();
  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 300 }), isModelBusy);
  assert.ok(Date.now() - started < 1000, "the deadline is what ended the wait");
  assert.deepEqual(stops, []);
  assert.equal(starts.length, 0);
  assert.equal(manager.modelPath, "/models/running.gguf");
  assert.equal(manager.ready, true);
});

test("a start with no time to wait is refused at once", async () => {
  const { manager, stops } = makeRunningManager(() => BUSY);

  const started = Date.now();
  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 0 }), isModelBusy);
  assert.ok(Date.now() - started < 100);
  assert.deepEqual(stops, []);
});

test("a server too busy to answer /slots counts as busy, and the wait still ends on time", async (t) => {
  // llama-server answers /slots between batches, so a long prompt holds the reply.
  const hung = http.createServer(() => {});
  await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    hung.closeAllConnections();
    hung.close();
  });
  const { manager, stops } = makeRunningManager(() => BUSY);
  delete manager._requestJson;
  manager.port = hung.address().port;

  const started = Date.now();
  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 300 }), isModelBusy);
  assert.ok(Date.now() - started < 1500);
  assert.deepEqual(stops, []);
});

test("a /slots read that fails outright does not hold the restart up", async () => {
  const { manager, starts, stops } = makeRunningManager(() => null);

  await manager.start("/models/other.gguf", { busyWaitMs: 5000 });
  assert.equal(stops.length, 1);
  assert.equal(starts.length, 1);
  manager.clearIdleTimer();
});

test("a server that failed its health check is replaced without asking it", async () => {
  let reads = 0;
  const { manager, starts } = makeRunningManager(() => {
    reads += 1;
    return BUSY;
  });
  manager.ready = false;

  await manager.start("/models/other.gguf", { busyWaitMs: 0 });
  assert.equal(reads, 0);
  assert.equal(starts.length, 1);
  manager.clearIdleTimer();
});

test("the running model stays available while another start waits for its turn", async () => {
  let answering = true;
  const { manager, starts, stops } = makeRunningManager(() => (answering ? BUSY : IDLE));

  const waiting = manager.start("/models/other.gguf", { busyWaitMs: 5000 });
  await pause(50);

  // A follow-up on the model that's answering is not queued behind the swap.
  await manager.start("/models/running.gguf");
  assert.deepEqual(stops, []);
  assert.equal(starts.length, 0);

  answering = false;
  manager.handoffUntil = 0;
  await waiting;
  assert.equal(starts[0].modelPath, "/models/other.gguf");
  manager.clearIdleTimer();
});

test("growing a busy server's context waits for its answer too", async () => {
  let answering = true;
  const { manager, starts, stops } = makeRunningManager(() => (answering ? BUSY : IDLE));

  await assert.rejects(
    manager.start("/models/running.gguf", { contextSize: 32768, busyWaitMs: 0 }),
    isModelBusy
  );
  assert.deepEqual(stops, []);

  answering = false;
  await manager.start("/models/running.gguf", { contextSize: 32768, busyWaitMs: 0 });
  assert.equal(starts[0].contextSize, 32768);
  manager.clearIdleTimer();
});

test("a request main is waiting on counts as busy", async () => {
  // Between sending it and the server taking it, /slots still reads idle.
  const { manager, stops } = makeRunningManager(() => IDLE);
  manager.activeRequest = {};

  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 0 }), isModelBusy);
  assert.deepEqual(stops, []);
});

test("a server just handed to a caller is kept until its request can arrive", async () => {
  // The renderer gets the port, then connects: /slots reads idle in between.
  const { manager, starts, stops } = makeRunningManager(() => IDLE);

  await manager.start("/models/running.gguf");
  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 100 }), isModelBusy);
  assert.deepEqual(stops, []);

  await manager.start("/models/other.gguf", { busyWaitMs: 5000 });
  assert.deepEqual(stops, ["/models/running.gguf"]);
  assert.equal(starts[0].modelPath, "/models/other.gguf");
  manager.clearIdleTimer();
});

test("a queued start does not take the server a finished start just loaded", async () => {
  const { manager, starts, stops } = makeRunningManager(() => IDLE);
  const doStart = manager._doStart;
  manager._doStart = async (modelPath, options) => {
    await pause(50);
    await doStart(modelPath, options);
  };

  const first = manager.start("/models/first.gguf", { busyWaitMs: 5000 });
  const second = manager.start("/models/second.gguf", { busyWaitMs: 5000 });
  let secondDone = false;
  second.then(() => {
    secondDone = true;
  });

  await first;
  assert.equal(manager.modelPath, "/models/first.gguf");
  await pause(200);
  assert.equal(secondDone, false, "the first caller's request gets there first");
  assert.equal(manager.modelPath, "/models/first.gguf");

  await second;
  assert.deepEqual(
    starts.map((start) => start.modelPath),
    ["/models/first.gguf", "/models/second.gguf"]
  );
  assert.deepEqual(stops, ["/models/running.gguf", "/models/first.gguf"]);
  manager.clearIdleTimer();
});

test("the deadline also covers waiting for another model to finish loading", async () => {
  const { manager } = makeManager();
  let finishLoad;
  manager._doStart = () => new Promise((resolve) => (finishLoad = resolve));

  const loading = manager.start("/models/slow.gguf");
  const started = Date.now();
  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 100 }), isModelBusy);
  assert.ok(Date.now() - started < 1000);

  finishLoad();
  await loading;
  manager.clearIdleTimer();
});

// A caller that gives up (a cancelled note action, Esc in chat) must not still
// swap its model in once the answer it waited for is done.
const isCancelled = (error) => error.code === "LOCAL_MODEL_CANCELLED";

test("a start cancelled while it waits ends at once and never swaps the model", async () => {
  const { manager, starts, stops } = makeRunningManager(() => BUSY);
  const caller = new AbortController();

  const waiting = manager.start("/models/other.gguf", { busyWaitMs: 60000, signal: caller.signal });
  await pause(300);
  const cancelledAt = Date.now();
  caller.abort();
  await assert.rejects(waiting, isCancelled);
  assert.ok(Date.now() - cancelledAt < 100, "the cancel, not the deadline, ended the wait");

  await pause(300);
  assert.deepEqual(stops, []);
  assert.equal(starts.length, 0);
  assert.equal(manager.modelPath, "/models/running.gguf");
});

test("a start cancelled before it asks is refused without touching the server", async () => {
  const { manager, starts, stops } = makeRunningManager(() => IDLE);
  const caller = new AbortController();
  caller.abort();

  await assert.rejects(manager.start("/models/other.gguf", { signal: caller.signal }), isCancelled);
  assert.deepEqual(stops, []);
  assert.equal(starts.length, 0);
});

test("a start cancelled while another model loads does not load its own afterwards", async () => {
  const { manager, starts } = makeManager();
  let finishLoad;
  const doStart = manager._doStart;
  manager._doStart = (modelPath, options) =>
    starts.length === 0
      ? new Promise((resolve) => (finishLoad = resolve)).then(() => doStart(modelPath, options))
      : doStart(modelPath, options);
  const caller = new AbortController();

  const loading = manager.start("/models/slow.gguf");
  const waiting = manager.start("/models/other.gguf", { signal: caller.signal });
  await pause(50);
  caller.abort();
  await assert.rejects(waiting, isCancelled);

  finishLoad();
  await loading;
  assert.deepEqual(
    starts.map((start) => start.modelPath),
    ["/models/slow.gguf"]
  );
  manager.clearIdleTimer();
});

test("a handoff made while /slots is being read outlives the idle answer", async () => {
  // The read was sent before the port went to its new caller, so its idle
  // answer says nothing about the request that caller is about to send.
  const { manager, starts, stops } = makeRunningManager(() => IDLE);
  let reads = 0;
  manager._requestJson = async () => {
    reads += 1;
    if (reads === 1) await manager.start("/models/running.gguf");
    return IDLE;
  };

  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 300 }), isModelBusy);
  assert.deepEqual(stops, []);
  assert.equal(starts.length, 0);
});

test("a request main sends while /slots is being read outlives the idle answer", async () => {
  const { manager, stops } = makeRunningManager(() => IDLE);
  manager._requestJson = async () => {
    manager.activeRequest = {};
    return IDLE;
  };

  await assert.rejects(manager.start("/models/other.gguf", { busyWaitMs: 0 }), isModelBusy);
  assert.deepEqual(stops, []);
});

// --- a revoked model only stops a server that is its own --------------------

const RUNNING_ID = "qwen3.5-0.8b-q4_k_m";
const OTHER_ID = "qwen3.5-9b-q4_k_m";

function llmPolicy(allowed, revision) {
  return {
    success: true,
    managed: true,
    authGeneration: 1,
    revision,
    policy: managedPolicy({ llm: { allowedModes: ["local"], allowedLocalModels: allowed } }),
  };
}

function withPolicy(manager) {
  const gate = createLocalModelPolicyGate({
    getPolicy: async () => llmPolicy([RUNNING_ID, OTHER_ID], 1),
    getIdentity: () => 1,
    getAppVersion: () => "1.11.1",
  });
  manager.localModelPolicy = gate;
  manager.localModelIdForPath = (modelPath) =>
    modelPath === "/models/running.gguf" ? RUNNING_ID : OTHER_ID;
  return gate;
}

// runInference and pre-warm call start() inside their own operation for the same model.
for (const nested of [false, true]) {
  test(`revoking a model waiting behind another model's answer leaves that answer running${nested ? ", nested in an operation" : ""}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let answering = true;
    const busyRead = Promise.withResolvers();
    const { manager, starts, stops } = makeRunningManager(() => {
      busyRead.resolve();
      return answering ? BUSY : IDLE;
    });
    const gate = withPolicy(manager);
    const start = () => manager.start("/models/other.gguf", { busyWaitMs: 60000 });

    const waiting = nested ? runLocalModelOperation(manager, "llm", OTHER_ID, start) : start();
    const outcome = waiting.then(
      () => "started",
      (error) => error.code
    );
    await busyRead.promise;
    await new Promise((resolve) => setImmediate(resolve));
    gate.update(llmPolicy([RUNNING_ID], 2));
    answering = false;

    // Neither polling nor the deadline can end the wait while time is frozen.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await Promise.race([outcome, Promise.resolve("pending")]), "POLICY_MODEL_BLOCKED");
    t.mock.timers.tick(60000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stops, []);
    assert.equal(starts.length, 0);
    assert.equal(manager.modelPath, "/models/running.gguf");
  });
}

test("revoking a model while its own server starts still stops that server", async () => {
  const { manager, stops } = makeRunningManager(() => IDLE);
  const gate = withPolicy(manager);
  let loading;
  manager._doStart = () => new Promise((resolve) => (loading = resolve));

  const starting = manager.start("/models/other.gguf");
  while (!loading) await pause(10);
  assert.equal(stops.length, 1, "the swap stopped the old server");
  gate.update(llmPolicy([RUNNING_ID], 2));
  assert.equal(stops.length, 2, "the revoked model's own startup was stopped");

  // A real load fails once its process is killed; this stub has to be let go.
  loading();
  await assert.rejects(starting, { code: "POLICY_MODEL_BLOCKED" });
});

test("a request cancelled on its way to the server is never sent", async () => {
  const { run, requests } = withReply({ content: "Cleaned text." });
  await run(async (manager) => {
    const caller = new AbortController();
    caller.abort();
    await assert.rejects(manager.inference(MESSAGES, { signal: caller.signal }), isCancelled);
  });
  assert.equal(requests.length, 0);
});

test("an old server exiting late does not take the new server's handle with it", async (t) => {
  // A server that ignored SIGTERM is SIGKILLed and stop() moves on before it
  // exits, so its close event lands after the next server has spawned.
  const portOf = () =>
    new Promise((resolve) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
  const healthServer = (port) => [
    "-e",
    `require("http").createServer((q,s)=>s.end("ok")).listen(${port},"127.0.0.1")`,
  ];
  const manager = new LlamaServerManager();
  const spawnServer = async () => {
    manager.port = await portOf();
    await manager._startWithBinary(
      process.execPath,
      healthServer(manager.port),
      process.env,
      10000
    );
    return manager.process;
  };

  const oldServer = await spawnServer();
  t.after(() => oldServer.kill("SIGKILL"));
  manager.process = null;
  const newServer = await spawnServer();
  t.after(() => newServer.kill("SIGKILL"));

  await new Promise((resolve) => {
    oldServer.once("close", resolve);
    oldServer.kill("SIGKILL");
  });

  assert.equal(manager.process, newServer);
  assert.equal(manager.ready, true);
  manager.stopHealthCheck();
});

test(
  "another process answering on the port before the server binds it is never taken for it",
  {
    skip:
      !["linux", "darwin"].includes(process.platform) &&
      "verifies real loopback listener ownership on Unix",
  },
  async (t) => {
    // The port was only probed free; the server binds it once it is up, and
    // whoever listens there first answers /health in its place
    const port = await new Promise((resolve) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    const received = [];
    const intruder = http.createServer((req, res) => {
      received.push(req.url);
      res.end("ok");
    });
    await new Promise((resolve) => intruder.listen(port, "127.0.0.1", resolve));
    t.after(() => intruder.close());

    const manager = new LlamaServerManager();
    manager.port = port;
    const started = manager._startWithBinary(
      process.execPath,
      [
        "-e",
        `setTimeout(()=>require("http").createServer((q,s)=>s.end("ok")).listen(${port},"127.0.0.1"),300)`,
      ],
      process.env,
      10000
    );
    t.after(() => manager.process?.kill("SIGKILL"));

    // The other process answers while it listens there: the attempt gives up
    // at once so the caller can retry on a fresh port
    await assert.rejects(started, { portTaken: true });
    assert.equal(manager.ready, false);
    assert.equal(manager.process, null);
    assert.ok(received.length > 0, "the other process was polled");
  }
);

test("a late owner check cannot revive an exited llama-server", async () => {
  const manager = new LlamaServerManager();
  manager.port = 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = (child) =>
    new Promise((resolve) => child.once("close", () => resolve("child")));

  await assert.rejects(
    manager._startWithBinary(process.execPath, ["-e", "process.exit(1)"], process.env, 10000),
    /llama-server process died during startup.*exit code: 1/
  );
  assert.equal(manager.ready, false);
  assert.equal(manager.process, null);
});

test("stop during the port scan prevents llama from spawning after shutdown", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.getServerBinaryPaths = () => ({ default: process.execPath, cpu: process.execPath });
  const scan = Promise.withResolvers();
  manager.findAvailablePort = () => scan.promise;
  let launches = 0;
  manager._startWithBinary = async () => {
    launches++;
    manager.ready = true;
  };
  const starting = manager.start(__filename);
  await manager.stop();
  scan.resolve(8221);
  await assert.rejects(starting, { code: "LOCAL_MODEL_CANCELLED" });
  assert.equal(launches, 0);
  assert.equal(manager.port, null);
  await manager.start(__filename);
  assert.equal(launches, 1);
});

test("stopping during the owner check cancels startup without a backend retry", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => {
    await manager.stop();
    return "child";
  };
  manager.findAvailablePort = () => assert.fail("unexpected backend retry");
  const binaries = { vulkan: process.execPath, cpu: process.execPath };
  await assert.rejects(
    manager._startWithGpuFallback(binaries, ["-e", "setTimeout(() => {}, 5000)", "--"], {}),
    { code: "LOCAL_MODEL_CANCELLED" }
  );
  assert.equal(manager.ready, false);
  assert.equal(manager.process, null);
});

test("a final startup timeout stops the live llama child before a retry", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "none";
  const start = () =>
    manager._startWithBinary(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      process.env,
      1
    );

  const pending = start();
  const child = manager.process;
  await assert.rejects(pending, /llama-server failed to start within/);
  assert.ok(child.exitCode != null || child.signalCode != null);
  assert.equal(manager.process, null);
  assert.equal(manager.ready, false);

  manager.checkPortOwner = async () => "child";
  await start();
  assert.equal(manager.ready, true);
});

test("a llama-server port whose listener the OS still can't name at the deadline is trusted", async (t) => {
  const manager = new LlamaServerManager();
  manager._buildEnv = () => ({});
  manager.findAvailablePort = async () => 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "unknown";
  const spawned = [];
  manager._startWithBinary = (function wrap(original) {
    return function startWithBinary(binary, ...rest) {
      spawned.push(binary);
      // A short deadline: "unknown" is asked again until it runs out
      const [, env, , signal] = rest;
      return original.call(
        this,
        process.execPath,
        ["-e", "setTimeout(()=>{},5000)"],
        env,
        300,
        signal
      );
    };
  })(manager._startWithBinary);
  t.after(() => manager.process?.kill("SIGKILL"));
  const baseArgs = manager._buildBaseArgs("/models/main.gguf", 8221, {});

  // The health answer stands once the deadline runs out, as before the check
  await manager._startWithGpuFallback(BINARIES, baseArgs, {});
  assert.deepEqual(spawned, [BINARIES.vulkan]);
  assert.equal(manager.ready, true);
});

test("usableContextSize reports the window the server actually has", async () => {
  await withStubServer({
    "/props": () => ({ payload: { default_generation_settings: { n_ctx: 32768 } } }),
  })(async (manager) => {
    assert.equal(await manager.usableContextSize(), 32768);
  });
});

test("usableContextSize returns null rather than guessing when props is unreadable", async () => {
  // A broken measurement must degrade to the estimate, never fail the request.
  await withStubServer({ "/props": () => ({ status: 500, payload: {} }) })(async (manager) => {
    assert.equal(await manager.usableContextSize(), null);
  });
  await withStubServer({})(async (manager) => {
    assert.equal(await manager.usableContextSize(), null);
  });
});

test("countPromptTokens prices the rendered template, not just the message text", async () => {
  let templatedWith = null;
  let tokenized = null;

  await withStubServer({
    "/apply-template": (body) => {
      templatedWith = JSON.parse(body);
      // The real server renders role tags and, with thinking disabled, an
      // empty <think></think> block. All of it costs context.
      return { payload: { prompt: "<|im_start|>system\nSYS<|im_end|>\nhello" } };
    },
    "/tokenize": (body) => {
      tokenized = JSON.parse(body);
      return { payload: { tokens: new Array(20514).fill(0) } };
    },
  })(async (manager) => {
    const messages = [
      { role: "system", content: "SYS" },
      { role: "user", content: "hello" },
    ];
    assert.equal(await manager.countPromptTokens(messages, { disableThinking: true }), 20514);
    assert.deepEqual(templatedWith.messages, messages);
    assert.deepEqual(templatedWith.chat_template_kwargs, { enable_thinking: false });
    assert.equal(tokenized.content, "<|im_start|>system\nSYS<|im_end|>\nhello");
  });
});

test("countPromptTokens returns null when the server cannot measure", async () => {
  await withStubServer({ "/apply-template": () => ({ status: 500, payload: {} }) })(
    async (manager) => {
      assert.equal(await manager.countPromptTokens([{ role: "user", content: "hi" }], {}), null);
    }
  );
});

// --- reading the reply ---------------------------------------------------
//
// With thinking on, `reasoning_content` is the reasoning, not the answer (#2187).

const MESSAGES = [{ role: "user", content: "hi" }];

// Stubs one chat completion and records the request bodies it receives.
function withReply(message, finishReason = "stop") {
  const requests = [];
  const run = withStubServer({
    "/v1/chat/completions": (body) => {
      requests.push(JSON.parse(body));
      return { payload: { choices: [{ message, finish_reason: finishReason }] } };
    },
  });
  return { run, requests };
}

const TRUNCATED = { code: "OUTPUT_TRUNCATED" };

test("reasoning never stands in for the answer when thinking was requested", async () => {
  const reasoningOnly = { content: "", reasoning_content: "Thinking Process:\n\n1. Analyze" };

  // Cut off mid-reasoning: there is no answer to return, so every caller gets
  // the truncation error rather than an empty string it would have to explain.
  const truncated = withReply(reasoningOnly, "length");
  await truncated.run(async (manager) => {
    await assert.rejects(manager.inference(MESSAGES, { disableThinking: false }), TRUNCATED);
    const strict = { disableThinking: false, requireCompleteOutput: true };
    await assert.rejects(manager.inference(MESSAGES, strict), TRUNCATED);
  });
  assert.equal(truncated.requests[0].chat_template_kwargs, undefined);

  // Finished with no answer: reaches strict callers such as dictation cleanup too.
  const finished = withReply(reasoningOnly, "stop");
  await finished.run(async (manager) => {
    const options = { disableThinking: false, requireCompleteOutput: true };
    assert.equal(await manager.inference(MESSAGES, options), "");
  });
});

test("a cut-off reply with no content is truncated even when thinking was suppressed", async () => {
  // gpt-oss ignores enable_thinking and reasons into reasoning_content anyway;
  // a budget spent entirely there is a cut-off reply, not a misrouted answer.
  const analysisOnly = withReply({ content: "", reasoning_content: "analysis..." }, "length");
  await analysisOnly.run(async (manager) => {
    await assert.rejects(manager.inference(MESSAGES, { disableThinking: true }), TRUNCATED);
  });
});

test("a cut-off reply that has content is still returned to lenient callers", async () => {
  // Only requireCompleteOutput callers reject a partial answer (#2130).
  const partial = withReply({ content: "Cleaned te", reasoning_content: "" }, "length");
  await partial.run(async (manager) => {
    assert.equal(await manager.inference(MESSAGES, { disableThinking: true }), "Cleaned te");
    await assert.rejects(manager.inference(MESSAGES, { requireCompleteOutput: true }), TRUNCATED);
  });
});

test("an answer routed into reasoning_content with thinking suppressed is still returned", async () => {
  // Some llama-server builds do this despite enable_thinking: false (#809).
  const misrouted = withReply({ content: "", reasoning_content: "Cleaned text." });
  await misrouted.run(async (manager) => {
    assert.equal(await manager.inference(MESSAGES, { disableThinking: true }), "Cleaned text.");
    assert.equal(await manager.inference(MESSAGES, {}), "Cleaned text.");
  });
  assert.deepEqual(misrouted.requests[0].chat_template_kwargs, { enable_thinking: false });
});

test("content is returned over reasoning_content whether or not thinking was on", async () => {
  const both = withReply({ content: "Cleaned text.", reasoning_content: "Thinking Process:" });
  await both.run(async (manager) => {
    assert.equal(await manager.inference(MESSAGES, { disableThinking: false }), "Cleaned text.");
    assert.equal(await manager.inference(MESSAGES, {}), "Cleaned text.");
  });
});

// --- Vulkan context step-down --------------------------------------------
//
// Sizing the context to the request is bounded by SYSTEM RAM, but a discrete
// GPU has its own memory that the app does not probe. A machine with plenty of
// RAM and a small card can therefore now ask for a context that will not fit
// in VRAM — a failure this change introduces. Dropping straight to CPU costs
// 10-30x; halving the context is far cheaper, so try that first.

function makeLadder(shouldFail, { contextSize = 32768 } = {}) {
  const manager = new LlamaServerManager();
  const attempts = [];
  manager._buildEnv = () => ({});
  manager._killCurrentProcess = async () => {};
  manager.findAvailablePort = async () => 8221;
  manager.draftModelPath = null;
  manager._startWithBinary = async (binary, args) => {
    const attempt = { binary, ctx: Number(args[args.indexOf("--ctx-size") + 1]) };
    attempts.push(attempt);
    if (shouldFail(attempt, args)) throw new Error(`stub fail: ${binary} ctx=${attempt.ctx}`);
  };
  const baseArgs = manager._buildBaseArgs("/models/main.gguf", 8221, { contextSize });
  return { manager, attempts, baseArgs, options: { contextSize } };
}

const BINARIES = { vulkan: "/bin/vulkan", cpu: "/bin/cpu" };

test("llama status only reports an active backend for a live, ready server", () => {
  const manager = new LlamaServerManager();
  manager.isAvailable = () => true;
  manager.modelPath = "/models/main.gguf";
  manager.activeBackend = "vulkan";
  manager.process = {};
  const status = () => {
    const { running, backend, gpuAccelerated } = manager.getStatus();
    return { running, backend, gpuAccelerated };
  };
  const inactive = { running: false, backend: null, gpuAccelerated: false };
  assert.deepEqual(status(), inactive);
  manager.ready = true;
  assert.equal(manager.getStatus().modelName, "main");
  assert.deepEqual(status(), { running: true, backend: "vulkan", gpuAccelerated: true });

  // A crash marks the process exited before close drains stdio and clears the handle.
  manager.process.exitCode = 1;
  assert.deepEqual(status(), inactive);
  manager.process = null;
  manager.ready = false;
  assert.deepEqual(status(), inactive);

  manager.process = {};
  manager.ready = true;
  manager.activeBackend = "cpu";
  manager._recordGpuFallback("driver unavailable");
  assert.deepEqual(status(), { running: true, backend: "cpu", gpuAccelerated: false });
  assert.equal(manager.getStatus().gpuFailed, true);
  assert.equal(manager.getStatus().gpuFailReason, "driver unavailable");
});

test("stop during a retry port scan prevents another backend launch", async () => {
  const { manager, attempts, baseArgs, options } = makeLadder(() => true);
  manager.findAvailablePort = async () => {
    await manager.stop();
    return 8222;
  };
  await assert.rejects(manager._startWithGpuFallback(BINARIES, baseArgs, options), {
    code: "LOCAL_MODEL_CANCELLED",
  });
  assert.equal(attempts.length, 1);
});

test("each retry binds the newly selected health-check port", async () => {
  const ports = [];
  const { manager, baseArgs, options } = makeLadder((attempt, args) => {
    ports.push(Number(args[args.indexOf("--port") + 1]));
    return attempt.binary === BINARIES.vulkan;
  });
  manager.port = 8221;
  manager.findAvailablePort = async () => manager.port + 1;
  await manager._startWithGpuFallback(BINARIES, baseArgs, options);
  assert.deepEqual(ports, [8221, 8222, 8223]);
  assert.equal(manager.port, ports.at(-1));
  assert.equal(baseArgs[baseArgs.indexOf("--port") + 1], "8221");
});

test("a Vulkan start that fails at a grown context retries smaller before dropping to CPU", async () => {
  // Vulkan only succeeds at the baseline context.
  const { manager, attempts, baseArgs, options } = makeLadder(
    (attempt) => attempt.binary === "/bin/vulkan" && attempt.ctx > 16384
  );

  await manager._startWithGpuFallback(BINARIES, baseArgs, options, []);

  assert.deepEqual(attempts, [
    { binary: "/bin/vulkan", ctx: 32768 },
    { binary: "/bin/vulkan", ctx: 16384 },
  ]);
  assert.equal(manager.activeBackend, "vulkan", "a live GPU beats a CPU fallback");
});

test("a baseline-context start keeps today's exact ladder, with no extra rung", async () => {
  // The step-down must not add an attempt when there is nothing to step down
  // to, or every existing failure path gets slower.
  const { manager, attempts, baseArgs, options } = makeLadder(() => true, {
    contextSize: 16384,
  });

  await assert.rejects(() => manager._startWithGpuFallback(BINARIES, baseArgs, options, []));

  assert.deepEqual(attempts, [
    { binary: "/bin/vulkan", ctx: 16384 },
    { binary: "/bin/cpu", ctx: 16384 },
  ]);
});

test("a context step-down is recorded, so the server reports what it actually has", async () => {
  const { manager, baseArgs, options } = makeLadder(
    (attempt) => attempt.binary === "/bin/vulkan" && attempt.ctx > 16384
  );

  await manager._startWithGpuFallback(BINARIES, baseArgs, options, []);

  // Otherwise the preflight would believe the request still fits and send a
  // prompt the server cannot take.
  assert.equal(manager.contextSize, 16384);
});

test("#3511: a launch error in _startWithBinary skips sibling Vulkan rungs and jumps straight to CPU", async (t) => {
  const { EventEmitter } = require("events");
  const Module = require("module");
  const llamaServerPath = require.resolve("../../src/helpers/llamaServer.js");

  for (const mode of ["sync-throw", "async-error"]) {
    const spawns = [];
    const origLoad = Module._load;
    const origCached = require.cache[llamaServerPath];
    delete require.cache[llamaServerPath];
    Module._load = function (request, parent, isMain) {
      if (request === "child_process") {
        return {
          ...origLoad.call(this, request, parent, isMain),
          spawn(binary, args) {
            spawns.push({
              binary,
              ctx: Number(args[args.indexOf("--ctx-size") + 1]),
              draft: args.includes("-md"),
            });
            if (binary === "/bin/vulkan" && mode === "sync-throw") {
              throw Object.assign(new Error("spawn UNKNOWN"), {
                code: "UNKNOWN",
                syscall: "spawn",
              });
            }
            const child = Object.assign(new EventEmitter(), {
              pid: binary === "/bin/cpu" ? 4242 : undefined,
              killed: false,
              exitCode: binary === "/bin/vulkan" ? -13 : null,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill() {
                this.killed = true;
              },
            });
            if (binary === "/bin/vulkan" && mode === "async-error") {
              setImmediate(() => {
                child.emit(
                  "error",
                  Object.assign(new Error("spawn EACCES"), { code: "EACCES", syscall: "spawn" })
                );
                child.emit("close", -13, null);
              });
            }
            return child;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const IsolatedLlamaServerManager = require(llamaServerPath);
      const manager = new IsolatedLlamaServerManager();
      manager._buildEnv = () => ({});
      manager._killCurrentProcess = async () => {
        manager.process = null;
      };
      manager.findAvailablePort = async () => 8221;
      manager.checkHealth = async () => spawns.at(-1)?.binary === "/bin/cpu";
      // The fake process has no socket: whoever answers is taken to be the child
      manager.checkPortOwner = async () => "child";
      manager.draftModelPath = "/models/draft.gguf";
      const baseArgs = manager._buildBaseArgs("/models/main.gguf", 8221, { contextSize: 32768 });

      await manager._startWithGpuFallback(BINARIES, baseArgs, { contextSize: 32768 }, [
        "-md",
        "/models/draft.gguf",
      ]);

      assert.deepEqual(
        spawns,
        [
          { binary: "/bin/vulkan", ctx: 32768, draft: true },
          { binary: "/bin/cpu", ctx: 32768, draft: true },
        ],
        `mode=${mode} skips Vulkan no-draft and reduced-context rungs`
      );
      assert.equal(manager.activeBackend, "cpu");
      manager.process = null;
    } finally {
      Module._load = origLoad;
      delete require.cache[llamaServerPath];
      if (origCached) require.cache[llamaServerPath] = origCached;
    }
  }
  t.diagnostic("verified both sync spawn throw and async child error");
});

test("a port-owner lookup that fails once does not fail the llama start", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  const answers = ["unknown", "child"];
  manager.checkPortOwner = async () => answers.shift() ?? "child";

  await manager._startWithBinary(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    process.env,
    10000
  );
  assert.equal(manager.ready, true);
  assert.deepEqual(answers, []);
});

test("a llama port another process holds fails the start without blaming the GPU", async () => {
  const { manager, attempts, baseArgs, options } = makeLadder(() => false);
  manager._startWithBinary = async (binary) => {
    attempts.push({ binary });
    throw Object.assign(new Error("another process is listening on port 8221"), {
      portTaken: true,
    });
  };
  await assert.rejects(manager._startWithGpuFallback(BINARIES, baseArgs, options), {
    portTaken: true,
  });
  assert.deepEqual(
    attempts.map((attempt) => attempt.binary),
    [BINARIES.vulkan]
  );
});

test("the next llama port scan starts past a port another process holds", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "other";

  await assert.rejects(
    manager._startWithBinary(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      process.env,
      10000
    ),
    { portTaken: true }
  );
  assert.equal(manager.takenPort, 8221);
  assert.notEqual(await manager.findAvailablePort(), 8221);
});

test("a llama port-owner lookup tool that can't run trusts the health answer at once", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "unavailable";
  const startedAt = Date.now();

  await manager._startWithBinary(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    process.env,
    120000
  );
  assert.ok(Date.now() - startedAt < 10000);
  assert.equal(manager.ready, true);
});

test("a llama port-owner lookup that stays unknown fails open after the cap without waiting for the deadline", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  manager.checkHealth = async () => true;
  let checks = 0;
  manager.checkPortOwner = async () => {
    checks++;
    return "unknown";
  };
  const startedAt = Date.now();

  await manager._startWithBinary(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    process.env,
    120000
  );
  assert.ok(Date.now() - startedAt < 10000);
  assert.equal(checks, 3);
  assert.equal(manager.ready, true);
});

// An "unknown" from a poll where the port answered must not outlive that
// answer: a server that then stops answering is a plain timeout, which lets
// the ladder fall back to the next backend.
test("an early unknown port owner doesn't decide a later llama timeout", async (t) => {
  const manager = new LlamaServerManager();
  t.after(() => manager.stop());
  manager.port = 8221;
  let healthChecks = 0;
  manager.checkHealth = async () => ++healthChecks === 1;
  manager.checkPortOwner = async () => "unknown";

  const error = await manager
    ._startWithBinary(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.env, 300)
    .then(
      () => null,
      (err) => err
    );
  assert.match(error?.message ?? "", /llama-server failed to start within 300ms/);
  assert.ok(healthChecks >= 2);
  assert.equal(manager.process, null);
});

test("#3822: real _startWithBinary classifies Windows Code Integrity exits (0xC0E90002 / 0xC0000428), skips sibling rungs, remembers failure across restarts, and clears on reset", async (t) => {
  const { EventEmitter } = require("events");
  const Module = require("module");
  const llamaServerPath = require.resolve("../../src/helpers/llamaServer.js");
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  t.after(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    delete process.env.LLAMA_GPU_FAILED;
    delete process.env.LLAMA_GPU_FAILED_REASON;
  });

  for (const ntstatus of [0xc0e90002, 0xc0000428]) {
    const expectedReason = `exit code 0x${ntstatus.toString(16).toUpperCase()}`;
    const spawns = [];
    const origLoad = Module._load;
    const origCached = require.cache[llamaServerPath];
    delete require.cache[llamaServerPath];
    delete process.env.LLAMA_GPU_FAILED;
    delete process.env.LLAMA_GPU_FAILED_REASON;

    Module._load = function (request, parent, isMain) {
      if (request === "child_process") {
        return {
          ...origLoad.call(this, request, parent, isMain),
          spawn(binary, args) {
            spawns.push({
              binary,
              ctx: Number(args[args.indexOf("--ctx-size") + 1]),
              draft: args.includes("-md"),
            });
            const isVulkan = binary === "/bin/vulkan";
            const child = Object.assign(new EventEmitter(), {
              pid: isVulkan ? 4141 : 4242,
              killed: false,
              exitCode: isVulkan ? ntstatus : null,
              signalCode: null,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill() {
                if (!this.killed) {
                  this.killed = true;
                  this.exitCode = 0;
                  setImmediate(() => this.emit("close", 0, null));
                }
              },
            });
            if (isVulkan) {
              // Emit a noisy stderr line before close to prove Code Integrity exit code wins
              setImmediate(() => {
                child.stderr.emit("data", Buffer.from("error: optional plugin load warning\n"));
                child.emit("close", ntstatus, null);
              });
            }
            return child;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const IsolatedLlamaServerManager = require(llamaServerPath);
      const manager = new IsolatedLlamaServerManager();
      const recordedFallbacks = [];
      manager.onGpuFallback = (info) => recordedFallbacks.push(info);
      manager._buildEnv = () => ({});
      manager._killCurrentProcess = async () => {
        manager.process = null;
      };
      manager.findAvailablePort = async () => 8221;
      manager.checkHealth = async () => spawns.at(-1)?.binary === "/bin/cpu";
      manager.checkPortOwner = async () => "child";
      manager.draftModelPath = "/models/draft.gguf";
      const baseArgs = manager._buildBaseArgs("/models/main.gguf", 8221, { contextSize: 32768 });

      await manager._startWithGpuFallback(BINARIES, baseArgs, { contextSize: 32768 }, [
        "-md",
        "/models/draft.gguf",
      ]);

      assert.deepEqual(
        spawns,
        [
          { binary: "/bin/vulkan", ctx: 32768, draft: true },
          { binary: "/bin/cpu", ctx: 32768, draft: true },
        ],
        `0x${ntstatus.toString(16)} skips sibling Vulkan rungs`
      );
      assert.equal(manager.activeBackend, "cpu");
      assert.equal(manager.getStatus().gpuFailed, true);
      assert.equal(manager.getStatus().gpuFailReason, expectedReason);
      assert.deepEqual(recordedFallbacks, [{ reason: expectedReason }]);

      // Idle stop preserves the failure, and the next start skips Vulkan without re-spawning it
      await manager.stop();
      assert.equal(manager.getStatus().gpuFailed, true);
      assert.equal(manager.getStatus().gpuFailReason, expectedReason);

      spawns.length = 0;
      await manager._startWithGpuFallback(BINARIES, baseArgs, { contextSize: 32768 }, [
        "-md",
        "/models/draft.gguf",
      ]);
      assert.deepEqual(
        spawns.map((s) => s.binary),
        ["/bin/cpu"],
        "remembered failure skips Vulkan on subsequent starts"
      );
      assert.equal(manager.getStatus().gpuFailed, true);
      assert.equal(manager.getStatus().gpuFailReason, expectedReason);

      // A fresh manager after app restart inherits the failure persisted by IPC handlers
      process.env.LLAMA_GPU_FAILED = "true";
      process.env.LLAMA_GPU_FAILED_REASON = expectedReason;
      const restarted = new IsolatedLlamaServerManager();
      assert.equal(restarted.getStatus().gpuFailed, true);
      assert.equal(restarted.getStatus().gpuFailReason, expectedReason);
      delete process.env.LLAMA_GPU_FAILED;
      delete process.env.LLAMA_GPU_FAILED_REASON;

      // Retry/reset clears the recorded failure so Vulkan is tried again
      manager.resetGpuDetection();
      assert.equal(manager.getStatus().gpuFailed, false);
      assert.equal(manager.getStatus().gpuFailReason, null);
      manager.process = null;
    } finally {
      Module._load = origLoad;
      delete require.cache[llamaServerPath];
      if (origCached) require.cache[llamaServerPath] = origCached;
    }
  }
});

test("#3822: multi-rung Vulkan failure records the final fatal Vulkan error and all-rungs-failed still records gpuFailed", async (t) => {
  t.after(() => {
    delete process.env.LLAMA_GPU_FAILED;
    delete process.env.LLAMA_GPU_FAILED_REASON;
  });

  // Rung 1 (draft) fails with exit code 1; Rung 2 (plain Vulkan) fails with ErrorDeviceLost.
  // The card should surface ErrorDeviceLost, not the recoverable draft failure.
  const { manager, baseArgs, options } = makeLadder(() => false);
  let vulkanTries = 0;
  manager._startWithBinary = async (binary) => {
    if (binary === BINARIES.vulkan) {
      vulkanTries++;
      if (vulkanTries === 1) {
        throw Object.assign(new Error("draft unsupported"), { gpuFailureReason: "exit code 1" });
      }
      throw Object.assign(new Error("device lost"), {
        gpuFailureReason: "ggml_vulkan: error ErrorDeviceLost",
      });
    }
  };

  await manager._startWithGpuFallback(BINARIES, baseArgs, options, [
    "--model-draft",
    "/d.gguf",
    "--spec-type",
    "draft-mtp",
  ]);
  assert.equal(manager.activeBackend, "cpu");
  assert.equal(manager.getStatus().gpuFailed, true);
  assert.equal(manager.getStatus().gpuFailReason, "ggml_vulkan: error ErrorDeviceLost");

  // If every rung (including CPU) fails, gpuFailed is still recorded
  manager.resetGpuDetection();
  manager._startWithBinary = async (binary) => {
    if (binary === BINARIES.vulkan) {
      throw Object.assign(new Error("blocked"), {
        isLaunchError: true,
        gpuFailureReason: "exit code 0xC0E90002",
      });
    }
    throw new Error("cpu failed too");
  };
  await assert.rejects(
    () => manager._startWithGpuFallback(BINARIES, baseArgs, options, []),
    /cpu failed too/
  );
  assert.equal(manager.getStatus().gpuFailed, true);
  assert.equal(manager.getStatus().gpuFailReason, "exit code 0xC0E90002");
});

test("#3822: _startWithBinary waits for stdio close so late stderr is captured in gpuFailureReason", async () => {
  const { EventEmitter } = require("events");
  const Module = require("module");
  const llamaServerPath = require.resolve("../../src/helpers/llamaServer.js");
  const origLoad = Module._load;
  const origCached = require.cache[llamaServerPath];
  delete require.cache[llamaServerPath];

  Module._load = function (request, parent, isMain) {
    if (request === "child_process") {
      return {
        ...origLoad.call(this, request, parent, isMain),
        spawn() {
          const child = Object.assign(new EventEmitter(), {
            pid: 5151,
            killed: false,
            exitCode: 1, // Already exited before close drains stderr
            signalCode: null,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill() {
              this.killed = true;
            },
          });
          setTimeout(() => {
            child.stderr.emit("data", Buffer.from("ggml_vulkan: error ErrorDeviceLost\n"));
            child.emit("close", 1, null);
          }, 20);
          return child;
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const IsolatedLlamaServerManager = require(llamaServerPath);
    const manager = new IsolatedLlamaServerManager();
    manager.port = 8221;
    manager.checkHealth = async () => false;
    await assert.rejects(
      () => manager._startWithBinary("/bin/vulkan", [], {}, 5000),
      (err) => {
        assert.equal(err.gpuFailureReason, "ggml_vulkan: error ErrorDeviceLost");
        return true;
      }
    );
  } finally {
    Module._load = origLoad;
    delete require.cache[llamaServerPath];
    if (origCached) require.cache[llamaServerPath] = origCached;
  }
});

test("#3822: a lower Vulkan rung succeeding clears gpuFailed instead of reporting a fallback", async (t) => {
  t.after(() => {
    delete process.env.LLAMA_GPU_FAILED;
    delete process.env.LLAMA_GPU_FAILED_REASON;
  });
  const { manager, attempts, baseArgs, options } = makeLadder(() => false);
  let vulkanTries = 0;
  manager._startWithBinary = async (binary) => {
    attempts.push({ binary });
    if (binary === BINARIES.vulkan && ++vulkanTries === 1) {
      throw Object.assign(new Error("draft failed"), { gpuFailureReason: "exit code 1" });
    }
  };

  await manager._startWithGpuFallback(BINARIES, baseArgs, options, [
    "--model-draft",
    "/d.gguf",
    "--spec-type",
    "draft-mtp",
  ]);

  assert.equal(manager.activeBackend, "vulkan");
  assert.equal(manager.getStatus().gpuFailed, false);
  assert.equal(manager.getStatus().gpuFailReason, null);
});
