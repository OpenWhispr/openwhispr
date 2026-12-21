// The calling half of the synchronous bridge to Postgres.
//
// Sends a request to the worker thread (see pgWorker.js), then blocks on
// Atomics.wait until the worker writes the reply into the shared buffer. While
// this thread is parked it cannot run callbacks, so the worker's 'error' and
// 'exit' events would never be seen: every wait carries a deadline instead,
// and a timeout is reported as a database error rather than a hang.

const path = require("node:path");
const v8 = require("node:v8");
const { Worker } = require("node:worker_threads");

const { toSqliteError } = require("./errors");

// The zone this process reads local times in, which is what SQLite's
// 'localtime' would have used.
function resolveTimeZone() {
  try {
    return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

const STATE_IDLE = 0;
const STATE_CHUNK = 1;
const STATE_FINAL = 2;

const DEFAULT_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_QUERY_TIMEOUT_MS = 120_000;

class SyncPgClient {
  constructor(options = {}) {
    this.options = options;
    this.queryTimeoutMs = options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    this.control = new SharedArrayBuffer(16);
    this.state = new Int32Array(this.control);
    this.data = new SharedArrayBuffer(options.bufferBytes ?? DEFAULT_BUFFER_BYTES);
    this.bytes = new Uint8Array(this.data);
    this.closed = false;
    this.lastWorkerError = null;

    this.worker = new Worker(path.join(__dirname, "pgWorker.js"), {
      workerData: {
        control: this.control,
        data: this.data,
        connection: options.connection,
        schema: options.schema || "public",
        statementTimeoutMs: options.statementTimeoutMs || 0,
        timeZone: options.timeZone || resolveTimeZone(),
      },
    });
    // A database connection should not be the reason the process stays up.
    this.worker.unref();
    this.worker.on("error", (error) => {
      this.lastWorkerError = error;
    });
    this.worker.on("exit", () => {
      this.closed = true;
    });

    const connected = this.request(
      { op: "connect" },
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    );
    this.backendPid = connected.backendPid;
  }

  request(message, timeoutMs = this.queryTimeoutMs) {
    if (this.closed) throw new Error("The database connection is not open");
    Atomics.store(this.state, 0, STATE_IDLE);
    this.worker.postMessage(message);
    const reply = this.#awaitReply(timeoutMs);
    if (reply.error) throw toSqliteError(reply.error);
    return reply.value;
  }

  #awaitReply(timeoutMs) {
    const chunks = [];
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    for (;;) {
      while (Atomics.load(this.state, 0) === STATE_IDLE) {
        const remaining = deadline === Infinity ? 1000 : deadline - Date.now();
        if (remaining <= 0) {
          this.destroy();
          throw new Error(
            this.lastWorkerError
              ? `Postgres worker failed: ${this.lastWorkerError.message}`
              : `Postgres query timed out after ${timeoutMs}ms`
          );
        }
        Atomics.wait(this.state, 0, STATE_IDLE, Math.min(remaining, 1000));
      }
      const state = Atomics.load(this.state, 0);
      const length = Atomics.load(this.state, 1);
      chunks.push(Buffer.from(this.bytes.subarray(0, length)));
      if (state === STATE_FINAL) break;
      Atomics.store(this.state, 0, STATE_IDLE);
      Atomics.notify(this.state, 0);
    }
    Atomics.store(this.state, 0, STATE_IDLE);
    return v8.deserialize(Buffer.concat(chunks));
  }

  query(text, values) {
    return this.request({ op: "query", text, values });
  }

  close() {
    if (this.closed) return;
    try {
      this.request({ op: "close" }, 5000);
    } catch {
      // A connection that is already gone needs no goodbye.
    }
    this.destroy();
  }

  destroy() {
    this.closed = true;
    void this.worker.terminate();
  }
}

module.exports = { SyncPgClient };
