const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const debugLogger = require("./debugLogger");
const { createAbortError } = require("./abortError");
const { computeTranscriptionTimeoutMs } = require("./transcriptionTimeout");
const { runLocalModelOperation, localModelOperationSignal } = require("./localModelPolicyGate");
const { lowerWindowsInferencePriority } = require("./windowsInferencePriority");
const { extractOnnxGpuFailureReason } = require("./onnxGpuFailureReason");
const { normalizeOnnxProvider, buildOnnxWorkerSpawnEnv } = require("./onnxSpawnEnv");

const WORKER_SCRIPT = path.join(__dirname, "..", "workers", "cohereOnnxWorker.js");
const LOAD_TIMEOUT_MS = 120_000;
const IDLE_UNLOAD_MS = 15 * 60 * 1000;
const FLOAT32_BYTES_PER_SECOND = 16000 * 4;
const STDERR_RING_LIMIT = 64;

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

class CohereOnnxServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.child = null;
    this.port = null;
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.provider = "cpu";
    this.cudaLibDir = null;
    this.gpuUuid = null;
    this._workerCudaLibDir = null;
    this._workerGpuUuid = null;
    this.lastStartOptions = { provider: "cpu", cudaLibDir: null, gpuUuid: null };
    this.gpuFallbackActive = false;
    this._stderrLines = [];
    this._lastExitCode = null;
    this._startedGpuKeys = new Set();
    this._transcribedGpuKeys = new Set();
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

  _gpuProofKey(provider, gpuUuid, modelDir) {
    return `${provider}|${gpuUuid || ""}|${modelDir || ""}`;
  }

  forgetGpuProofs(backend) {
    const prune = (set) => {
      if (!backend) {
        set.clear();
        return;
      }
      const prefix = `${backend}|`;
      for (const key of set) {
        if (key.startsWith(prefix)) set.delete(key);
      }
    };
    prune(this._startedGpuKeys);
    prune(this._transcribedGpuKeys);
  }

  _pushStderr(chunk) {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line) continue;
      this._stderrLines.push(line);
      if (this._stderrLines.length > STDERR_RING_LIMIT) {
        this._stderrLines.shift();
      }
      debugLogger.warn("cohere onnx worker stderr", { line });
    }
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

  async _spawnWorker({ cudaLibDir = null, gpuUuid = null } = {}) {
    const nextCudaLibDir = cudaLibDir || null;
    const nextGpuUuid = gpuUuid || null;

    // ld.so reads LD_LIBRARY_PATH and CUDA reads CUDA_VISIBLE_DEVICES once at
    // process launch, so changing either requires a fresh worker process.
    if (
      this.child &&
      this.port &&
      this._workerCudaLibDir === nextCudaLibDir &&
      this._workerGpuUuid === nextGpuUuid
    ) {
      return;
    }

    if (this.child || this.port) {
      this._killWorker("Cohere ONNX worker environment changed");
    }

    this._stderrLines = [];
    this._lastExitCode = null;
    const env = buildOnnxWorkerSpawnEnv({
      cudaLibDir: nextCudaLibDir,
      gpuUuid: nextGpuUuid,
    });

    if (this._forkWorker) {
      const { child, port } = await this._forkWorker(WORKER_SCRIPT, {
        env,
        cudaLibDir: nextCudaLibDir,
        gpuUuid: nextGpuUuid,
      });
      this.child = child;
      this.port = port;
      this._workerCudaLibDir = nextCudaLibDir;
      this._workerGpuUuid = nextGpuUuid;
      child.stderr?.on("data", (chunk) => this._pushStderr(chunk));
      port.on("message", (event) => this._onMessage(event.data ?? event));
      port.start?.();
      child.on("exit", (code) => this._onExit(child, code));
      return;
    }

    const { utilityProcess, MessageChannelMain } = require("electron");
    const child = utilityProcess.fork(WORKER_SCRIPT, [], {
      serviceName: "openwhispr-cohere-onnx",
      stdio: "pipe",
      env,
      execArgv: ["--max-old-space-size=1024"],
    });

    child.stderr?.on("data", (chunk) => this._pushStderr(chunk));
    child.stdout?.on("data", (chunk) => this._pushStderr(chunk));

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

    const { port1, port2 } = new MessageChannelMain();
    port1.on("message", (event) => this._onMessage(event.data));
    port1.start();
    child.postMessage("init", [port2]);
    child.on("exit", (code) => this._onExit(child, code));

    this.child = child;
    this.port = port1;
    this._workerCudaLibDir = nextCudaLibDir;
    this._workerGpuUuid = nextGpuUuid;
    lowerWindowsInferencePriority(child.pid);
    debugLogger.info("Cohere ONNX worker spawned", {
      pid: child.pid,
      hasCudaLibDir: Boolean(nextCudaLibDir),
      hasGpuUuid: Boolean(nextGpuUuid),
    });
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

  _onExit(child, code) {
    if (child !== this.child) return;
    const wasRunning = this.ready;
    this._lastExitCode = code;
    this._clearIdleTimer();
    this.child = null;
    this._closePort();
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.provider = "cpu";
    this.cudaLibDir = null;
    this.gpuUuid = null;
    this._workerCudaLibDir = null;
    this._workerGpuUuid = null;

    const err = new Error(`Cohere ONNX worker exited unexpectedly (code ${code})`);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(err);
    }
    this.pending.clear();
    if (wasRunning) {
      this.emit("gpu-status-changed", this.getStatus());
    }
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
    this._clearIdleTimer();
    this.child = null;
    this._closePort();
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.provider = "cpu";
    this.cudaLibDir = null;
    this.gpuUuid = null;
    this._workerCudaLibDir = null;
    this._workerGpuUuid = null;
    const err = new Error(reason);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(err);
    }
    this.pending.clear();
    if (child) {
      try {
        child.kill();
      } catch {}
    }
  }

  async _loadOnProvider(modelName, modelDir, { provider, cudaLibDir, gpuUuid }, stopSignal) {
    await this._spawnWorker({ cudaLibDir, gpuUuid });
    await this._request(
      "load",
      { modelDir, provider },
      { timeoutMs: LOAD_TIMEOUT_MS, signal: stopSignal }
    );
    this.ready = true;
    this.modelName = modelName;
    this.modelDir = modelDir;
    this.provider = provider;
    this.cudaLibDir = cudaLibDir;
    this.gpuUuid = gpuUuid;
    this.lastStartOptions = { provider, cudaLibDir, gpuUuid };
  }

  async start(modelName, modelDir, options = {}) {
    const stopSignal = this.stopSignal;
    const provider = normalizeOnnxProvider(options?.provider);
    const normalizedOptions = {
      provider,
      cudaLibDir: provider === "cuda" ? options?.cudaLibDir || null : null,
      gpuUuid: provider === "cuda" ? options?.gpuUuid || null : null,
    };
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () =>
        this._policyAllowedStart(
          modelName,
          modelDir,
          normalizedOptions,
          localModelOperationSignal(this, stopSignal)
        ),
      { onAbort: () => !stopSignal.aborted && this.stop() }
    );
  }

  async _policyAllowedStart(modelName, modelDir, gpuOptions, stopSignal) {
    const { provider, cudaLibDir, gpuUuid } = gpuOptions;

    while (this.startupPromise || this.stoppingPromise) {
      if (this.stoppingPromise) await this.stoppingPromise;
      if (stopSignal.aborted) throw createAbortError("Cohere ONNX server stopped");
      if (this.startupPromise) {
        if (
          this.starting?.modelName === modelName &&
          this.starting?.modelDir === modelDir &&
          this.starting?.provider === provider &&
          this.starting?.cudaLibDir === cudaLibDir &&
          this.starting?.gpuUuid === gpuUuid
        ) {
          return this.startupPromise;
        }
        await this.startupPromise.catch(() => {});
      }
    }
    if (stopSignal.aborted) throw createAbortError("Cohere ONNX server stopped");

    if (
      this.ready &&
      this.child &&
      this.modelName === modelName &&
      this.modelDir === modelDir &&
      this.provider === provider &&
      this._workerCudaLibDir === cudaLibDir &&
      this._workerGpuUuid === gpuUuid
    ) {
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
    this.starting = { modelName, modelDir, provider, cudaLibDir, gpuUuid };
    this.startupPromise = (async () => {
      try {
        try {
          await this._loadOnProvider(modelName, modelDir, gpuOptions, stopSignal);
          this.gpuFallbackActive = false;
          if (provider !== "cpu") {
            this._startedGpuKeys.add(this._gpuProofKey(provider, gpuUuid, modelDir));
          }
          this._resetIdleTimer();
          this.emit("gpu-status-changed", this.getStatus());
          return true;
        } catch (gpuError) {
          if (provider === "cpu" || stopSignal.aborted || gpuError?.isAbort) {
            throw gpuError;
          }
          const stderr = this._stderrLines.join("\n");
          const exitCode = this._lastExitCode;
          const isTimeout = /timeout/i.test(gpuError?.message || "");
          const reason = extractOnnxGpuFailureReason({
            errorMessage: gpuError?.message || "",
            stderr,
            exitCode,
            timeoutMs: isTimeout ? LOAD_TIMEOUT_MS : null,
          });
          const proven = this._startedGpuKeys.has(this._gpuProofKey(provider, gpuUuid, modelDir));
          debugLogger.warn("Cohere ONNX GPU load failed; falling back to CPU", {
            provider,
            modelName,
            reason,
            proven,
            error: gpuError?.message,
          });
          this._killWorker("Cohere ONNX GPU load failed");
          await this._loadOnProvider(
            modelName,
            modelDir,
            { provider: "cpu", cudaLibDir: null, gpuUuid: null },
            stopSignal
          );
          this.gpuFallbackActive = true;
          this._resetIdleTimer();
          this.emit("onnx-gpu-fallback", {
            backend: provider,
            fallbackBackend: "cpu",
            reason,
            proven,
          });
          this.emit("gpu-status-changed", this.getStatus());
          return true;
        }
      } catch (error) {
        this._killWorker();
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
    const makeCopy = () => {
      const buf = new ArrayBuffer(samplesBuffer.byteLength);
      new Uint8Array(buf).set(
        new Uint8Array(samplesBuffer.buffer, samplesBuffer.byteOffset, samplesBuffer.byteLength)
      );
      return buf;
    };

    const startTime = Date.now();
    this._clearIdleTimer();
    try {
      const activeProvider = this.provider;
      const activeModelName = this.modelName;
      const activeModelDir = this.modelDir;
      const activeGpuUuid = this.gpuUuid;
      try {
        const result = await this._request(
          "transcribe",
          { samplesBuffer: makeCopy(), sampleRate, language, transcriptMode },
          { timeoutMs, signal }
        );
        if (activeProvider !== "cpu") {
          this._transcribedGpuKeys.add(
            this._gpuProofKey(activeProvider, activeGpuUuid, activeModelDir)
          );
        }
        return { text: result?.text || "", elapsed: Date.now() - startTime };
      } catch (error) {
        if (
          activeProvider === "cpu" ||
          signal?.aborted ||
          error?.isAbort ||
          this.stopSignal.aborted ||
          !activeModelName ||
          !activeModelDir
        ) {
          throw error;
        }
        const stderr = this._stderrLines.join("\n");
        const exitCode = this._lastExitCode;
        const isTimeout = /timeout/i.test(error?.message || "");
        const reason = extractOnnxGpuFailureReason({
          errorMessage: error?.message || "",
          stderr,
          exitCode,
          timeoutMs: isTimeout ? timeoutMs : null,
        });
        const proven = this._transcribedGpuKeys.has(
          this._gpuProofKey(activeProvider, activeGpuUuid, activeModelDir)
        );
        debugLogger.warn("Cohere ONNX GPU inference failed; falling back to CPU", {
          provider: activeProvider,
          modelName: activeModelName,
          reason,
          proven,
          error: error?.message,
        });
        this._killWorker("Cohere ONNX GPU inference failed");
        await this.start(activeModelName, activeModelDir, { provider: "cpu" });
        this.gpuFallbackActive = true;
        this.emit("onnx-gpu-fallback", {
          backend: activeProvider,
          fallbackBackend: "cpu",
          reason,
          proven,
        });
        this.emit("gpu-status-changed", this.getStatus());
        const retryResult = await this._request(
          "transcribe",
          { samplesBuffer: makeCopy(), sampleRate, language, transcriptMode },
          { timeoutMs, signal }
        );
        return { text: retryResult?.text || "", elapsed: Date.now() - startTime };
      }
    } finally {
      if (this.ready && this.activeTranscriptions.size === 0) {
        this._resetIdleTimer();
      }
    }
  }

  async stop() {
    const wasRunning = this.ready;
    this.stopController.abort();
    this.stopController = new AbortController();
    const startup = this.startupPromise;
    this.activeTranscriptions.clear();
    this._clearIdleTimer();

    const child = this.child;
    const port = this.port;
    this.child = null;
    this.port = null;
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.provider = "cpu";
    this.cudaLibDir = null;
    this.gpuUuid = null;
    this._workerCudaLibDir = null;
    this._workerGpuUuid = null;
    this.gpuFallbackActive = false;

    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(createAbortError("Cohere ONNX server stopped"));
    }
    this.pending.clear();

    this.stoppingPromise = (async () => {
      try {
        try {
          port?.close();
        } catch {}
        if (child) {
          try {
            child.kill();
          } catch {}
        }
      } finally {
        this.stoppingPromise = null;
      }
    })();

    await this.stoppingPromise;
    await startup?.catch(() => {});
    if (wasRunning) {
      this.emit("gpu-status-changed", this.getStatus());
    }
  }

  getStatus() {
    const running = this.ready && this.child !== null;
    const gpuBackend =
      running && (this.provider === "cuda" || this.provider === "dml") ? this.provider : null;
    return {
      available: this.isAvailable(),
      running,
      starting: this.startupPromise !== null,
      port: null,
      modelName: this.modelName || this.starting?.modelName || null,
      backend: "onnx-runtime",
      gpuAccelerated: running && gpuBackend !== null,
      gpuBackend,
    };
  }
}

module.exports = CohereOnnxServer;
module.exports.isOnnxRuntimeBindingAvailable = isOnnxRuntimeBindingAvailable;
module.exports.buildOnnxWorkerSpawnEnv = buildOnnxWorkerSpawnEnv;
module.exports.LOAD_TIMEOUT_MS = LOAD_TIMEOUT_MS;
