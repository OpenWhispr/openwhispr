const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const WhisperServerManager = require("../../src/helpers/whisperServer");
const {
  shouldFallbackToCpuAfterRequestError,
  shouldRetryAfterServerReplaced,
} = require("../../src/helpers/whisperServer");
const { CUDA_KERNEL_IMAGE_STDERR } = require("./harness/whisperServerStderr");

const base = {
  isConnectionError: true,
  useGpu: true,
  isRemote: false,
  stopRequested: false,
  generationChanged: false,
  processExited: true,
};

test("falls back when a local GPU server drops the connection and exits", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError(base), true);
});

test("skips a failure that is not a connection error (server answered)", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, isConnectionError: false }), false);
});

test("skips a CPU server (nothing to fall back to)", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, useGpu: false }), false);
});

test("skips a remote server (its process is not ours to restart)", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, isRemote: true }), false);
});

test("skips when the server was stopped on purpose", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, stopRequested: true }), false);
});

test("skips when another start replaced the server mid-request", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, generationChanged: true }), false);
});

test("skips when the server process is still alive (request refused, not a crash)", () => {
  assert.equal(shouldFallbackToCpuAfterRequestError({ ...base, processExited: false }), false);
});

const replacedBase = {
  isConnectionError: true,
  isRemote: false,
  stopRequested: false,
  ready: true,
  sameModel: true,
};

test("retries against the server a concurrent caller already restarted", () => {
  assert.equal(shouldRetryAfterServerReplaced(replacedBase), true);
});

test("skips the replaced-server retry for a failure that is not a connection error", () => {
  assert.equal(
    shouldRetryAfterServerReplaced({ ...replacedBase, isConnectionError: false }),
    false
  );
});

test("skips the replaced-server retry when the server is now remote", () => {
  assert.equal(shouldRetryAfterServerReplaced({ ...replacedBase, isRemote: true }), false);
});

test("skips the replaced-server retry after an intentional stop", () => {
  assert.equal(shouldRetryAfterServerReplaced({ ...replacedBase, stopRequested: true }), false);
});

test("skips the replaced-server retry while the replacement is not ready", () => {
  assert.equal(shouldRetryAfterServerReplaced({ ...replacedBase, ready: false }), false);
});

test("skips the replaced-server retry when the replacement switched model", () => {
  assert.equal(shouldRetryAfterServerReplaced({ ...replacedBase, sameModel: false }), false);
});

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("revoked Whisper retry cannot dispatch after a peer replacement becomes ready", async (t) => {
  const { createLocalModelPolicyGate } = require("../../src/helpers/localModelPolicyGate");
  for (const accountChange of [false, true]) {
    let identity = 1;
    const gate = createLocalModelPolicyGate({
      getPolicy: async () => ({ success: true, managed: false }),
      getIdentity: () => identity,
      getAppVersion: () => "1.11.1",
    });
    const pendingStart = createDeferred();
    const firstRequest = createDeferred();
    const waitingForReplacement = createDeferred();
    let manager;
    let requests = 0;
    const { server, port } = await startServer((req, res) => {
      requests++;
      if (requests === 1) {
        manager.startGeneration++;
        manager.startupPromise = {
          catch: () => {
            waitingForReplacement.resolve();
            return pendingStart.promise;
          },
        };
        req.socket.destroy();
        firstRequest.resolve();
      } else res.end(JSON.stringify({ text: "prohibited retry" }));
    });
    t.after(() => server.close());
    manager = createManager(port, { useCuda: true });
    manager.localModelPolicy = gate;
    manager.localModelIdForPath = () => "base";
    manager.stop = async () => {
      manager._stopRequested = true;
    };
    const result = manager.transcribe(Buffer.from("audio"));
    await firstRequest.promise;
    await waitingForReplacement.promise;
    if (accountChange) {
      identity++;
      gate.cancelJobs();
      gate.invalidate();
    } else
      gate.update({
        success: true,
        managed: true,
        policy: require("./harness/policyFixtures").managedPolicy({
          transcription: { allowedModes: ["local"], allowedLocalModels: [] },
        }),
      });
    manager._stopRequested = false;
    manager.ready = true;
    pendingStart.resolve();
    await assert.rejects(result, {
      code: accountChange ? "POLICY_UNRESOLVABLE" : "POLICY_MODEL_BLOCKED",
    });
    assert.equal(requests, 1, "revoked audio must not reach the replacement server");
  }
});

test("LAN Whisper inference does not apply the built-in local-model catalog", async (t) => {
  const { createLocalModelPolicyGate } = require("../../src/helpers/localModelPolicyGate");
  let requests = 0;
  const { server, port } = await startServer((_req, res) => {
    requests++;
    res.end(JSON.stringify({ text: "LAN result" }));
  });
  t.after(() => server.close());
  const manager = createManager(port, { useCuda: false });
  manager.isRemote = true;
  manager.localModelPolicy = createLocalModelPolicyGate({
    getPolicy: async () => ({ success: false }),
    getIdentity: () => 1,
    getAppVersion: () => "1.11.1",
  });
  assert.equal((await manager.transcribe(Buffer.from("audio"))).text, "LAN result");
  assert.equal(requests, 1);
});

function createManager(port, { useCuda, useVulkan = false, fallbackToVulkan = false }) {
  const manager = new WhisperServerManager();
  manager.ready = true;
  manager.hostname = "127.0.0.1";
  manager.port = port;
  manager.useCuda = useCuda;
  manager.useVulkan = useVulkan;
  manager.canConvert = true;
  manager.process = {};
  manager._lastProcessInfo = () => ({ stderr: "", exitCode: null, signal: null });
  manager.modelPath = "/tmp/model.bin";
  manager.lastStartOptions = { useCuda, useVulkan, fallbackToVulkan };
  manager._convertToWav = async (buffer) => buffer;
  return manager;
}

test("falls back to CPU and retries once when the CUDA server dies mid-request", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      // The real child's close handler clears this before the socket drops.
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
    manager.useCuda = false;
    manager.ready = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.equal(requestCount, 2);
  assert.equal(fallbackEvents, 1);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].modelPath, "/tmp/model.bin");
  assert.equal(startCalls[0].options.useCuda, false);
  assert.equal(startCalls[0].options.useVulkan, false);
});

test("falls back to an available Vulkan pack when CUDA dies mid-request", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true, fallbackToVulkan: true });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
    manager.useCuda = false;
    manager.useVulkan = true;
    manager.ready = true;
  };

  let fallbackBackend = null;
  manager.on("cuda-fallback", (details) => {
    fallbackBackend = details.fallbackBackend;
  });

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.equal(requestCount, 2);
  assert.equal(fallbackBackend, "vulkan");
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].options.useCuda, false);
  assert.equal(startCalls[0].options.useVulkan, true);
  assert.equal(Object.hasOwn(startCalls[0].options, "fallbackToVulkan"), false);
  assert.equal(manager.gpuFallbackActive, false);
});

test("falls back to CPU and emits gpu-fallback when a Vulkan server dies mid-request", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: false, useVulkan: true });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
    manager.useVulkan = false;
    manager.ready = true;
  };

  const events = [];
  manager.on("cuda-fallback", () => events.push("cuda-fallback"));
  manager.on("gpu-fallback", () => events.push("gpu-fallback"));

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.equal(requestCount, 2);
  assert.deepEqual(events, ["gpu-fallback"]);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].options.useCuda, false);
  assert.equal(startCalls[0].options.useVulkan, false);
});

test("the mid-transcription fallback carries the crashed server's error line", async (t) => {
  let manager;
  let requestCount = 0;
  // An earlier request's output; the abort is printed while serving this one
  let stderr = "whisper_print_timings:    total time =   640.12 ms\n";

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      stderr += CUDA_KERNEL_IMAGE_STDERR;
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });
  // What _doStart records for the server it spawned: its output and how it ended
  manager._lastProcessInfo = () => ({ stderr, exitCode: null, signal: "SIGABRT" });
  manager.start = async () => {
    // The CPU restart spawns a new process, so the reason must be read before it
    manager._lastProcessInfo = () => ({ stderr: "", exitCode: null, signal: null });
    manager.useCuda = false;
    manager.ready = true;
  };

  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.deepEqual(events, [
    {
      reason: "CUDA error: no kernel image is available for execution on the device",
      fallbackBackend: "cpu",
      proven: false,
    },
  ]);
});

test("the mid-transcription reason ignores what earlier requests printed", async (t) => {
  let manager;
  let requestCount = 0;
  // A bad earlier request left an error line in the long-running server's stderr
  const stderr =
    "error: failed to read audio data\nwhisper_print_timings:    total time =   9.12 ms\n";

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      // A driver crash: the process dies without printing anything
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: false, useVulkan: true });
  manager._lastProcessInfo = () => ({ stderr, exitCode: 3221225477, signal: null });
  manager.start = async () => {
    manager._lastProcessInfo = () => ({ stderr: "", exitCode: null, signal: null });
    manager.useVulkan = false;
    manager.ready = true;
  };

  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(payload));

  await manager.transcribe(Buffer.from("audio"));

  assert.deepEqual(events, [
    { reason: "exit code 0xC0000005", fallbackBackend: "cpu", proven: false },
  ]);
});

test("falls back to CPU when a peer's replacement is another doomed CUDA server", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      // Crash, then simulate a peer restarting with CUDA still enabled.
      manager.process = null;
      manager.startGeneration += 1;
      manager.ready = true;
      // The replacement is a new process: its output is read from the start
      manager._lastProcessInfo = () => ({
        stderr: CUDA_KERNEL_IMAGE_STDERR,
        exitCode: null,
        signal: "SIGABRT",
      });
      req.socket.destroy();
      return;
    }
    if (requestCount === 2) {
      // The replacement CUDA server aborts at its first kernel launch too.
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });
  // The crashed server's long output, longer than all of the replacement's
  const crashedStderr = "whisper_print_timings:    total time =   640.12 ms\n".repeat(40);
  manager._lastProcessInfo = () => ({ stderr: crashedStderr, exitCode: null, signal: null });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
    manager.useCuda = false;
    manager.ready = true;
  };

  const fallbackEvents = [];
  manager.on("cuda-fallback", (payload) => fallbackEvents.push(payload));

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.equal(requestCount, 3);
  assert.deepEqual(fallbackEvents, [
    {
      reason: "CUDA error: no kernel image is available for execution on the device",
      fallbackBackend: "cpu",
      proven: false,
    },
  ]);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].options.useCuda, false);
});

test("does not fall back when the request fails on a CPU server", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    manager.process = null;
    req.socket.destroy();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: false });

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );

  assert.equal(requestCount, 1);
  assert.equal(startCalled, false);
  assert.equal(fallbackEvents, 0);
});

test("recovers both callers when two concurrent requests hit the same crash", async (t) => {
  let manager;
  let requestCount = 0;
  const crashing = [];

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount <= 2) {
      // Drop both sockets only once both requests are in flight against the CUDA server.
      crashing.push(req);
      if (crashing.length === 2) {
        manager.process = null;
        for (const pending of crashing) pending.socket.destroy();
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  const startCalls = [];
  manager.start = async (mp, options) => {
    startCalls.push({ modelPath: mp, options });
    manager.startGeneration += 1;
    manager.useCuda = false;
    manager.ready = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  const results = await Promise.all([
    manager.transcribe(Buffer.from("audio-a")),
    manager.transcribe(Buffer.from("audio-b")),
  ]);

  assert.equal(results[0].text, "hello");
  assert.equal(results[1].text, "hello");
  assert.equal(fallbackEvents, 1);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].options.useCuda, false);
  assert.equal(requestCount, 4);
});

test("waits for a peer's in-flight restart before retrying", async (t) => {
  let manager;
  let requestCount = 0;
  let restartFinished = false;
  let restartFinishedWhenRetried = null;
  const restarted = createDeferred();

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      manager.process = null;
      manager.startGeneration += 1;
      manager.ready = false;
      manager.startupPromise = restarted.promise;
      setTimeout(() => {
        manager.ready = true;
        manager.useCuda = false;
        manager.startupPromise = null;
        restartFinished = true;
        restarted.resolve();
      }, 100);
      req.socket.destroy();
      return;
    }
    restartFinishedWhenRetried = restartFinished;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.equal(requestCount, 2);
  assert.equal(restartFinishedWhenRetried, true);
  assert.equal(startCalls.length, 0);
  assert.equal(fallbackEvents, 0);
});

test("throws the original error when the peer's restart fails", async (t) => {
  let manager;
  let requestCount = 0;
  const restarted = createDeferred();

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    manager.process = null;
    manager.startGeneration += 1;
    manager.ready = false;
    manager.startupPromise = restarted.promise;
    setTimeout(() => {
      manager.startupPromise = null;
      restarted.reject(new Error("boom"));
    }, 100);
    req.socket.destroy();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  const startCalls = [];
  manager.start = async (modelPath, options) => {
    startCalls.push({ modelPath, options });
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );

  assert.equal(requestCount, 1);
  assert.equal(startCalls.length, 0);
  assert.equal(fallbackEvents, 0);
});

test("aborts the fallback when a stop request lands during the exit wait", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    setTimeout(() => {
      manager._stopRequested = true;
      manager.process = null;
    }, 100);
    req.socket.destroy();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );

  assert.equal(requestCount, 1);
  assert.equal(startCalled, false);
  assert.equal(fallbackEvents, 0);
});

test("does not fall back while the CUDA server process stays alive", async (t) => {
  let requestCount = 0;

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    req.socket.destroy();
  });
  t.after(() => server.close());

  const manager = createManager(port, { useCuda: true });

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );

  assert.equal(requestCount, 1);
  assert.equal(manager.process !== null, true);
  assert.equal(startCalled, false);
  assert.equal(fallbackEvents, 0);
});

test("_waitForProcessExit resolves true immediately when no process is tracked", async () => {
  const manager = new WhisperServerManager();
  manager.process = null;

  const startedAt = Date.now();
  const exited = await manager._waitForProcessExit(500);
  const elapsed = Date.now() - startedAt;

  assert.equal(exited, true);
  assert.ok(elapsed < 100, `expected no wait, took ${elapsed}ms`);
});

test("_waitForProcessExit resolves false after the deadline while the process stays alive", async () => {
  const manager = new WhisperServerManager();
  manager.process = {};

  const startedAt = Date.now();
  const exited = await manager._waitForProcessExit(120);
  const elapsed = Date.now() - startedAt;

  assert.equal(exited, false);
  assert.ok(elapsed >= 120, `expected the full deadline, took ${elapsed}ms`);
  assert.ok(elapsed < 1500, `expected the deadline to bound the wait, took ${elapsed}ms`);
});

test("_waitForProcessExit resolves true as soon as the process exits mid-wait", async () => {
  const manager = new WhisperServerManager();
  manager.process = {};
  setTimeout(() => {
    manager.process = null;
  }, 60);

  const startedAt = Date.now();
  const exited = await manager._waitForProcessExit(1000);
  const elapsed = Date.now() - startedAt;

  assert.equal(exited, true);
  assert.ok(elapsed < 800, `expected an early exit, took ${elapsed}ms`);
});

test("propagates the CPU restart failure without notifying (CPU never came up)", async (t) => {
  let manager;

  const { server, port } = await startServer((req) => {
    manager.process = null;
    req.socket.destroy();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });
  manager.start = async () => {
    throw new Error("boom");
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.equal(err.message, "boom");
      return true;
    }
  );

  assert.equal(fallbackEvents, 0);
});

test("rejects immediately for a CPU server without waiting for process exit", async (t) => {
  let requestCount = 0;

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    req.socket.destroy();
  });
  t.after(() => server.close());

  // The process stays alive: the old code polled it for the full exit timeout.
  const manager = createManager(port, { useCuda: false });

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  const startedAt = Date.now();
  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1000, `expected an immediate rejection, took ${elapsed}ms`);
  assert.equal(requestCount, 1);
  assert.equal(manager.process !== null, true);
  assert.equal(startCalled, false);
  assert.equal(fallbackEvents, 0);
});

test("an aborted request rejects with AbortError and never triggers CPU fallback", async (t) => {
  let manager;
  const controller = new AbortController();
  const gotRequest = createDeferred();

  const { server, port } = await startServer(() => {
    // Hold the request open and simulate the crash-like state that would arm
    // the fallback path if the abort were treated as a connection error.
    manager.process = null;
    gotRequest.resolve();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  const pending = assert.rejects(
    () => manager.transcribe(Buffer.from("audio"), { signal: controller.signal }),
    (err) => {
      assert.equal(err.name, "AbortError");
      return true;
    }
  );
  await gotRequest.promise;
  controller.abort();
  await pending;

  assert.equal(startCalled, false, "a cancel must never restart the server");
  assert.equal(fallbackEvents, 0);
});

test("a pre-aborted signal rejects before any request is sent", async (t) => {
  let requestCount = 0;
  const { server, port } = await startServer(() => {
    requestCount += 1;
  });
  t.after(() => server.close());

  const manager = createManager(port, { useCuda: false });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio"), { signal: controller.signal }),
    (err) => {
      assert.equal(err.name, "AbortError");
      return true;
    }
  );

  assert.equal(requestCount, 0);
});

test("does not fall back after an intentional stop", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req) => {
    requestCount += 1;
    manager.process = null;
    req.socket.destroy();
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });
  manager._stopRequested = true;

  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  let fallbackEvents = 0;
  manager.on("cuda-fallback", () => {
    fallbackEvents += 1;
  });

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.ok(err.message.startsWith("whisper-server request failed"));
      return true;
    }
  );

  assert.equal(requestCount, 1);
  assert.equal(startCalled, false);
  assert.equal(fallbackEvents, 0);
});

// A GPU setup that already transcribed is known to work on this machine, so its
// later failure (sleep, a driver reset) is reported as proven: main keeps it off
// only for the session instead of remembering it in WHISPER_GPU_FAILED. #2265
test("reports a crash as proven once the backend has transcribed", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 2) {
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true });
  manager.gpuProofKey = "gpu:cuda||/tmp/model.bin";
  manager.start = async () => {
    manager.useCuda = false;
    manager.ready = true;
  };

  const payloads = [];
  manager.on("cuda-fallback", (payload) => payloads.push(payload));

  await manager.transcribe(Buffer.from("audio"));
  assert.deepEqual([...manager.transcribedGpuKeys], ["gpu:cuda||/tmp/model.bin"]);

  const result = await manager.transcribe(Buffer.from("audio"));

  assert.equal(result.text, "hello");
  assert.deepEqual(
    payloads.map(({ proven }) => proven),
    [true]
  );
});

test("reports a crash as not proven when the setup started but never transcribed", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: false, useVulkan: true });
  manager.gpuProofKey = "gpu:vulkan:default||/tmp/model.bin";
  // A build below the card's kernel floor starts fine and crashes at its first
  // inference (#1578): starting must not count as proof for that crash.
  manager.startedGpuKeys.add(manager.gpuProofKey);
  manager.start = async () => {
    manager.useVulkan = false;
    manager.ready = true;
  };

  const payloads = [];
  manager.on("gpu-fallback", (payload) => payloads.push(payload));

  await manager.transcribe(Buffer.from("audio"));

  assert.deepEqual(
    payloads.map(({ proven }) => proven),
    [false]
  );
  // The CPU retry that answered is not a GPU success.
  assert.deepEqual([...manager.transcribedGpuKeys], []);
});

test("a proven CUDA crash passes its proof to the Vulkan start that follows", async (t) => {
  let manager;
  let requestCount = 0;

  const { server, port } = await startServer((req, res) => {
    requestCount += 1;
    if (requestCount === 2) {
      manager.process = null;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "hello" }));
  });
  t.after(() => server.close());

  manager = createManager(port, { useCuda: true, fallbackToVulkan: true });
  manager.gpuProofKey = "gpu:cuda||/tmp/model.bin";
  const startOptions = [];
  manager.start = async (modelPath, options) => {
    startOptions.push(options);
    manager.useCuda = false;
    manager.useVulkan = true;
    manager.ready = true;
  };

  await manager.transcribe(Buffer.from("audio"));
  await manager.transcribe(Buffer.from("audio"));

  assert.equal(startOptions.length, 1);
  assert.equal(startOptions[0].useVulkan, true);
  assert.equal(startOptions[0].cascadeProven, true);
});

for (const [label, dropSocket] of [
  ["clean mid-body EOF (TCP FIN)", (socket) => socket?.destroy()],
  ["mid-body socket reset (TCP RST)", (socket) => socket?.resetAndDestroy()],
]) {
  test(`rejects with isConnectionError on ${label} after 200 headers on CPU server`, async (t) => {
    const timers = new Set();
    const { server, port } = await startServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
        res.flushHeaders();
        res.write('{"text":"par', () => {
          const timer = setTimeout(() => {
            timers.delete(timer);
            dropSocket(res.socket);
          }, 10);
          timer.unref();
          timers.add(timer);
        });
      });
    });
    t.after(() => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });

    const manager = createManager(port, { useCuda: false });
    await assert.rejects(
      () => manager.transcribe(Buffer.from("audio")),
      (err) => {
        assert.equal(err.isConnectionError, true);
        assert.match(err.message, /^whisper-server request failed:/);
        return true;
      }
    );
  });

  test(`falls back to CPU when a CUDA server hits ${label} mid-response body`, async (t) => {
    let manager;
    let requestCount = 0;
    const timers = new Set();

    const { server, port } = await startServer((req, res) => {
      requestCount += 1;
      req.resume();
      req.on("end", () => {
        if (requestCount === 1) {
          res.socket?.setNoDelay(true);
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
          res.flushHeaders();
          res.write('{"text":"par', () => {
            const timer = setTimeout(() => {
              timers.delete(timer);
              manager.process = null;
              dropSocket(res.socket);
            }, 10);
            timer.unref();
            timers.add(timer);
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "recovered" }));
      });
    });
    t.after(() => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });

    manager = createManager(port, { useCuda: true });
    manager.start = async () => {
      manager.useCuda = false;
      manager.ready = true;
    };

    let fallbackEvents = 0;
    manager.on("cuda-fallback", () => {
      fallbackEvents += 1;
    });

    const result = await manager.transcribe(Buffer.from("audio"));
    assert.equal(result.text, "recovered");
    assert.equal(requestCount, 2);
    assert.equal(fallbackEvents, 1);
  });
}

test("rejects with isConnectionError on premature res close without end or error and removes abort listener", async (t) => {
  const { EventEmitter } = require("node:events");
  const originalRequest = http.request;
  http.request = (_options, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = false;
      cb(res);
      res.emit("data", Buffer.from('{"text":"par'));
      res.emit("close");
    };
    return req;
  };
  t.after(() => {
    http.request = originalRequest;
  });

  let removedCount = 0;
  const signal = {
    aborted: false,
    addEventListener() {},
    removeEventListener() {
      removedCount += 1;
    },
    throwIfAborted() {},
  };

  const manager = createManager(8178, { useCuda: false });
  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio"), { signal }),
    (err) => {
      assert.equal(err.isConnectionError, true);
      assert.match(err.message, /response closed prematurely/);
      return true;
    }
  );
  assert.equal(removedCount, 1);
});

test("aborts cleanly after 200 headers arrive on the client without triggering CPU fallback", async (t) => {
  let manager;
  const controller = new AbortController();
  const responseReceived = createDeferred();
  const originalRequest = http.request;
  http.request = function wrappedRequest(...args) {
    const req = originalRequest.apply(this, args);
    req.once("response", () => responseReceived.resolve());
    return req;
  };
  t.after(() => {
    http.request = originalRequest;
  });

  const { server, port } = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      manager.process = null;
      res.socket?.setNoDelay(true);
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
      res.flushHeaders();
      res.write('{"text":"par');
    });
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  manager = createManager(port, { useCuda: true });
  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  const pending = assert.rejects(
    () => manager.transcribe(Buffer.from("audio"), { signal: controller.signal }),
    (err) => err.name === "AbortError"
  );
  await responseReceived.promise;
  controller.abort();
  await pending;

  assert.equal(startCalled, false);
});

test("preserves timeout error mid-body when destroy synchronously emits res error and close", async (t) => {
  const { EventEmitter } = require("node:events");
  let manager;
  const originalRequest = http.request;
  http.request = (_options, cb) => {
    let res;
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {
      res.emit("error", new Error("aborted"));
      res.emit("close");
    };
    req.end = () => {
      res = new EventEmitter();
      res.statusCode = 200;
      res.complete = false;
      cb(res);
      res.emit("data", Buffer.from('{"text":"par'));
      queueMicrotask(() => {
        manager.process = null;
        req.emit("timeout");
      });
    };
    return req;
  };
  t.after(() => {
    http.request = originalRequest;
  });

  manager = createManager(8178, { useCuda: true });
  let startCalled = false;
  manager.start = async () => {
    startCalled = true;
  };

  await assert.rejects(
    () => manager.transcribe(Buffer.from("audio")),
    (err) => {
      assert.equal(err.message, "whisper-server request timed out");
      assert.equal(err.isConnectionError, undefined);
      return true;
    }
  );
  assert.equal(startCalled, false);
});
