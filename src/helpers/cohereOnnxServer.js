const fs = require("node:fs");
const path = require("node:path");
const debugLogger = require("./debugLogger");
const { createAbortError } = require("./abortError");
const { computeTranscriptionTimeoutMs } = require("./transcriptionTimeout");
const { runLocalModelOperation, localModelOperationSignal } = require("./localModelPolicyGate");
const { lowerWindowsInferencePriority } = require("./windowsInferencePriority");

const WORKER_SCRIPT = path.join(__dirname, "..", "workers", "cohereOnnxWorker.js");
const LOAD_TIMEOUT_MS = 120_000;
const IDLE_UNLOAD_MS = 15 * 60 * 1000;
const STOP_TIMEOUT_MS = 2000;
const FLOAT32_BYTES_PER_SECOND = 16000 * 4;

let cachedOrtAvailable = null;

function isOnnxRuntimeBindingAvailable() {
  if (cachedOrtAvailable !== null) return cachedOrtAvailable;
  // onnxruntime-node ships no darwin/x64 prebuilt binding since 1.24.
  if (process.platform === "darwin" && process.arch === "x64") {
    cachedOrtAvailable = false;
    return false;
  }
  try {
    const pkgPath = require.resolve("onnxruntime-node/package.json");
    const bindingPath = path.join(
      path.dirname(pkgPath),
      "bin",
      "napi-v6",
      process.platform,
      process.arch,
      "onnxruntime_binding.node"
    );
    cachedOrtAvailable = fs.existsSync(bindingPath);
  } catch {
    cachedOrtAvailable = false;
  }
  return cachedOrtAvailable;
}

class CohereOnnxServer {
  constructor(options = {}) {
    this.child = null;
    this.port = null;
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.startupPromise = null;
    this.starting = null;
    this.stoppingPromise = null;
    this.stopController = new AbortController();
    this.activeTranscriptions = new Set();
    this.pending = new Map();
    this.nextRequestId = 1;
    this.idleTimer = null;
    this.keepResident = false;
    this.maxConcurrentDecodes = 1;
    this._availabilityCheck = options.availabilityCheck || isOnnxRuntimeBindingAvailable;
    this._forkWorker = options.forkWorker || null;
  }

  isAvailable() {
    return Boolean(this._availabilityCheck());
  }

  get stopSignal() {
    return this.stopController.signal;
  }

  reserveTranscription() {
    const release = () => {
      this.activeTranscriptions.delete(release);
      if (this.activeTranscriptions.size === 0 && this.ready) {
        this._resetIdleTimer();
      }
    };
    this.activeTranscriptions.add(release);
    this._clearIdleTimer();
    return release;
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  setKeepResident(keepResident) {
    const next = Boolean(keepResident);
    if (this.keepResident === next) return;
    this.keepResident = next;
    if (next) {
      this._clearIdleTimer();
    } else if (this.ready && !this.startupPromise && this.activeTranscriptions.size === 0) {
      this._resetIdleTimer();
    }
  }

  _resetIdleTimer() {
    this._clearIdleTimer();
    if (this.keepResident || !this.ready || this.activeTranscriptions.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeTranscriptions.size === 0 && !this.startupPromise) {
        debugLogger.info("Unloading idle Cohere ONNX worker", { modelName: this.modelName });
        this.stop().catch(() => {});
      }
    }, IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }

  async _spawnWorker(stopSignal) {
    if (this.child && this.port) return;

    if (this._forkWorker) {
      const { child, port } = await this._forkWorker(WORKER_SCRIPT);
      if (stopSignal?.aborted) {
        try {
          port?.close();
        } catch {}
        await this._terminateChild(child);
        throw createAbortError("Cohere ONNX server stopped");
      }
      this.child = child;
      this.port = port;
      port.on("message", (event) => this._onMessage(event.data ?? event));
      port.start?.();
      child.on("exit", (code) => this._onExit(child, code));
      return;
    }

    const { utilityProcess, MessageChannelMain } = require("electron");
    const child = utilityProcess.fork(WORKER_SCRIPT, [], {
      serviceName: "openwhispr-cohere-onnx",
      stdio: "pipe",
      env: { ...process.env },
      execArgv: ["--max-old-space-size=1024"],
    });

    const forwardLog = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line) debugLogger.warn("cohere onnx worker stderr", { line });
      }
    };
    child.stderr?.on("data", forwardLog);
    child.stdout?.on("data", forwardLog);

    await new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.removeListener("error", onError);
        resolve();
      };
      const onError = (err) => {
        child.removeListener("spawn", onSpawn);
        reject(err);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    if (stopSignal?.aborted) {
      await this._terminateChild(child);
      throw createAbortError("Cohere ONNX server stopped");
    }

    const { port1, port2 } = new MessageChannelMain();
    port1.on("message", (event) => this._onMessage(event.data));
    port1.start();
    child.postMessage("init", [port2]);
    child.on("exit", (code) => this._onExit(child, code));

    this.child = child;
    this.port = port1;
    lowerWindowsInferencePriority(child.pid);
    debugLogger.info("Cohere ONNX worker spawned", { pid: child.pid });
  }

  _onMessage(reply) {
    const entry = this.pending.get(reply.id);
    if (!entry) return;
    this.pending.delete(reply.id);
    clearTimeout(entry.timeout);
    if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
    if (reply.error) {
      entry.reject(new Error(reply.error.message));
    } else {
      entry.resolve(reply.result);
    }
  }

  _closePort() {
    if (!this.port) return;
    try {
      this.port.close();
    } catch {}
    this.port = null;
  }

  _resetWorkerState(error) {
    this._clearIdleTimer();
    this.child = null;
    this._closePort();
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;

    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(error);
    }
    this.pending.clear();
  }

  _onExit(child, code) {
    if (child !== this.child) return;
    this._resetWorkerState(new Error(`Cohere ONNX worker exited unexpectedly (code ${code})`));
  }

  _request(method, payload, { timeoutMs, signal } = {}) {
    if (!this.child || !this.port) {
      return Promise.reject(new Error("Cohere ONNX worker is not running"));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError("Cohere ONNX transcription cancelled"));
    }

    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      };

      const timeout = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new Error(`Cohere ONNX worker request timeout: ${method}`));
        debugLogger.warn("Cohere ONNX worker request timeout; killing worker", { method });
        this._killWorker();
      }, timeoutMs || LOAD_TIMEOUT_MS);

      let onAbort = null;
      if (signal) {
        onAbort = () => {
          if (!this.pending.delete(id)) return;
          cleanup();
          reject(createAbortError("Cohere ONNX transcription cancelled"));
          this._killWorker();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve, reject, timeout, signal, onAbort });
      try {
        // MessagePortMain only transfers ports, not ArrayBuffers — payload buffers are cloned.
        this.port.postMessage({ id, method, payload });
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err);
      }
    });
  }

  _killWorker(reason = "Cohere ONNX worker restarted") {
    const child = this.child;
    this._resetWorkerState(reason instanceof Error ? reason : new Error(reason));
    if (!child) return this.stoppingPromise ?? Promise.resolve();
    const previous = this.stoppingPromise;
    const stopping = (
      previous ? previous.then(() => this._terminateChild(child)) : this._terminateChild(child)
    ).finally(() => {
      if (this.stoppingPromise === stopping) this.stoppingPromise = null;
    });
    this.stoppingPromise = stopping;
    return stopping;
  }

  _terminateChild(child) {
    if (!child) return Promise.resolve();
    if (typeof child.once !== "function" || child.pid === undefined) {
      try {
        child.kill();
      } catch {}
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        child.removeListener?.("exit", finish);
        resolve();
      };
      const timer = setTimeout(finish, STOP_TIMEOUT_MS);
      timer.unref?.();
      child.once("exit", finish);
      try {
        if (child.kill() === false) finish();
      } catch {
        finish();
      }
    });
  }

  async start(modelName, modelDir) {
    const stopSignal = this.stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () =>
        this._policyAllowedStart(modelName, modelDir, localModelOperationSignal(this, stopSignal)),
      { onAbort: () => !stopSignal.aborted && this.stop() }
    );
  }

  async _policyAllowedStart(modelName, modelDir, stopSignal) {
    while (this.startupPromise || this.stoppingPromise) {
      if (this.stoppingPromise) await this.stoppingPromise;
      if (stopSignal.aborted) throw createAbortError("Cohere ONNX server stopped");
      if (this.startupPromise) {
        if (
          this.starting?.modelName === modelName &&
          this.starting?.modelDir === modelDir &&
          !this.starting.stopSignal?.aborted
        ) {
          return this.startupPromise;
        }
        await this.startupPromise.catch(() => {});
      }
    }
    if (stopSignal.aborted) throw createAbortError("Cohere ONNX server stopped");

    if (this.ready && this.child && this.modelName === modelName && this.modelDir === modelDir) {
      this._resetIdleTimer();
      return true;
    }

    if (!this.isAvailable()) {
      throw new Error(
        "Cohere Transcribe 2 requires ONNX Runtime, which is unavailable on this architecture."
      );
    }

    this._clearIdleTimer();
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.starting = { modelName, modelDir, stopSignal };
    this.startupPromise = (async () => {
      try {
        await this._spawnWorker(stopSignal);
        await this._request(
          "load",
          { modelDir },
          { timeoutMs: LOAD_TIMEOUT_MS, signal: stopSignal }
        );
        this.ready = true;
        this.modelName = modelName;
        this.modelDir = modelDir;
        this._resetIdleTimer();
        return true;
      } catch (error) {
        await this._killWorker();
        throw error;
      } finally {
        this.startupPromise = null;
        this.starting = null;
      }
    })();

    return this.startupPromise;
  }

  async transcribe(samplesBuffer, sampleRate = 16000, options = {}) {
    const { language, transcriptMode = "clean", signal } = options;
    if (!this.ready || !this.child) {
      throw new Error("Cohere ONNX worker is not ready");
    }

    const durationSeconds = samplesBuffer.byteLength / FLOAT32_BYTES_PER_SECOND;
    const timeoutMs = computeTranscriptionTimeoutMs(durationSeconds);
    const copy = new ArrayBuffer(samplesBuffer.byteLength);
    new Uint8Array(copy).set(
      new Uint8Array(samplesBuffer.buffer, samplesBuffer.byteOffset, samplesBuffer.byteLength)
    );

    const startTime = Date.now();
    this._clearIdleTimer();
    try {
      const result = await this._request(
        "transcribe",
        { samplesBuffer: copy, sampleRate, language, transcriptMode },
        { timeoutMs, signal }
      );
      return { text: result?.text || "", elapsed: Date.now() - startTime };
    } finally {
      if (this.ready && this.activeTranscriptions.size === 0) {
        this._resetIdleTimer();
      }
    }
  }

  async stop() {
    this.stopController.abort();
    this.stopController = new AbortController();
    const startup = this.startupPromise;
    this.activeTranscriptions.clear();
    await this._killWorker(createAbortError("Cohere ONNX server stopped"));
    await startup?.catch(() => {});
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      running: this.ready && this.child !== null,
      starting: this.startupPromise !== null,
      port: null,
      modelName: this.modelName || this.starting?.modelName || null,
      backend: "onnx-runtime",
    };
  }
}

module.exports = CohereOnnxServer;
module.exports.isOnnxRuntimeBindingAvailable = isOnnxRuntimeBindingAvailable;
