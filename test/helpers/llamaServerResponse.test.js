const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");

const LlamaServerManager = require("../../src/helpers/llamaServer.js");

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

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve({
        port: server.address().port,
        close: async () => {
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

function createManager(port) {
  const manager = new LlamaServerManager();
  manager.ready = true;
  manager.process = {};
  manager.port = port;
  return manager;
}

function withMockedHttpRequest(t, requestImpl) {
  const originalRequest = http.request;
  http.request = requestImpl;
  t.after(() => {
    http.request = originalRequest;
  });
}

const splitCases = [
  {
    name: "2-byte Cyrillic",
    text: "Привет, это тестовый ответ",
    char: "П",
    offsets: [1],
  },
  {
    name: "3-byte Chinese (1+2)",
    text: "这是一个测试响应",
    char: "这",
    offsets: [1],
  },
  {
    name: "3-byte Japanese (2+1)",
    text: "日本語のレスポンス",
    char: "日",
    offsets: [2],
  },
  {
    name: "4-byte emoji (1+1+1+1)",
    text: "日本語のテスト 🎙️",
    char: "🎙",
    offsets: [1, 2, 3],
  },
];

for (const { name, text, char, offsets } of splitCases) {
  test(`_requestJson keeps ${name} split across response reads intact`, async (t) => {
    const payload = Buffer.from(JSON.stringify({ prompt: text }), "utf8");
    const { port, close } = await startChunkedServer(splitInsideChar(payload, char, offsets));
    t.after(close);

    const manager = createManager(port);
    t.after(() => manager.clearIdleTimer());

    const result = await manager._requestJson("/apply-template", { messages: [] });
    assert.deepEqual(result, { prompt: text });
  });

  test(`inference keeps ${name} split across response reads intact`, async (t) => {
    const payload = Buffer.from(
      JSON.stringify({
        choices: [{ message: { content: text }, finish_reason: "stop" }],
      }),
      "utf8"
    );
    const { port, close } = await startChunkedServer(splitInsideChar(payload, char, offsets));
    t.after(close);

    const manager = createManager(port);
    t.after(() => manager.clearIdleTimer());

    const result = await manager.inference([{ role: "user", content: "hi" }], {});
    assert.equal(result, text);
  });
}

test("inference keeps split UTF-8 intact in non-200 error bodies", async (t) => {
  const errorText = "Ошибка обработки 🎙️";
  const payload = Buffer.from(JSON.stringify({ error: errorText }), "utf8");
  const { port, close } = await startChunkedServer(splitInsideChar(payload, "🎙", [2]), 500);
  t.after(close);

  const manager = createManager(port);
  t.after(() => manager.clearIdleTimer());

  await assert.rejects(
    () => manager.inference([{ role: "user", content: "hi" }], {}),
    (err) => {
      assert.match(err.message, /llama-server returned status 500:/);
      assert.ok(err.message.includes(errorText), `expected intact UTF-8 error, got ${err.message}`);
      return true;
    }
  );
});

test("_requestJson resolves null on mid-body socket reset", async (t) => {
  const { port, close } = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
      res.flushHeaders();
      res.write('{"partial":');
      setTimeout(() => res.socket?.resetAndDestroy(), 10);
    });
  });
  t.after(close);

  const manager = createManager(port);
  t.after(() => manager.clearIdleTimer());

  assert.equal(await manager._requestJson("/props"), null);
});

test("_requestJson resolves null on premature res close without end or error", async (t) => {
  withMockedHttpRequest(t, (_options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = false;
      cb(res);
      res.emit("data", Buffer.from('{"partial":'));
      res.emit("close");
    };
    return req;
  });

  const manager = createManager(8221);
  assert.equal(await manager._requestJson("/slots"), null);
});

test("_requestJson preserves timeout sentinel when destroy emits res error/close synchronously", async (t) => {
  const sentinel = Symbol("timeout");
  withMockedHttpRequest(t, (_options, cb) => {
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
      res.emit("data", Buffer.from("{"));
      queueMicrotask(() => req.emit("timeout"));
    };
    return req;
  });

  const manager = createManager(8221);
  assert.equal(await manager._requestJson("/slots", null, 50, sentinel), sentinel);
});

test("inference rejects and clears activeRequest on mid-body socket reset", async (t) => {
  const { port, close } = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
      res.flushHeaders();
      res.write('{"choices":[');
      setTimeout(() => res.socket?.resetAndDestroy(), 10);
    });
  });
  t.after(close);

  const manager = createManager(port);
  t.after(() => manager.clearIdleTimer());

  await assert.rejects(
    () => manager.inference([{ role: "user", content: "hi" }], {}),
    /llama-server request failed:/
  );
  assert.equal(manager.activeRequest, null);
});

test("inference rejects and clears activeRequest on premature res close without end or error", async (t) => {
  withMockedHttpRequest(t, (_options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = false;
      cb(res);
      res.emit("data", Buffer.from('{"choices":['));
      res.emit("close");
    };
    return req;
  });

  const manager = createManager(8221);
  t.after(() => manager.clearIdleTimer());

  await assert.rejects(
    () => manager.inference([{ role: "user", content: "hi" }], {}),
    /response closed prematurely/
  );
  assert.equal(manager.activeRequest, null);
});

test("cancelInference mid-body rejects cleanly without hanging", async (t) => {
  let headersSentResolve;
  const headersSent = new Promise((resolve) => {
    headersSentResolve = resolve;
  });
  const { port, close } = await startServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
      res.flushHeaders();
      res.write('{"choices":[');
      headersSentResolve();
    });
  });
  t.after(close);

  const manager = createManager(port);
  t.after(() => manager.clearIdleTimer());

  const pending = manager.inference([{ role: "user", content: "hi" }], {});
  await headersSent;
  setTimeout(() => manager.cancelInference(), 10);

  await assert.rejects(() => pending, /llama-server request failed:/);
  assert.equal(manager.activeRequest, null);
});
