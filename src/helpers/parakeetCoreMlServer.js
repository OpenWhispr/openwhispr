const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const {
  runLocalModelOperation,
  assertLocalModelOperation,
  localModelOperationSignal,
  isLocalModelPolicyRefusal,
} = require("./localModelPolicyGate");
const debugLogger = require("./debugLogger");
const {
  findAvailablePort,
  resolveBinaryPath,
  gracefulStopProcess,
} = require("../utils/serverUtils");
const {
  MAX_UNKNOWN_OWNER_CHECKS,
  getPortListenerOwnership,
  isLiveChild,
  warnPortOwnerUnchecked,
} = require("../utils/portListenerOwner");
const { getSafeTempDir } = require("./safeTempDir");
const { createAbortError } = require("./abortError");
const sidecarPidFile = require("./sidecarPidFile");
const { computeTranscriptionTimeoutMs } = require("./transcriptionTimeout");
const { isAppleSiliconMac, getCoreMlModelSpec } = require("./parakeetCoreMlCatalog");

// Distinct port range from sherpa-onnx WS server (6006-6029).
const PORT_RANGE_START = 6030;
const PORT_RANGE_END = 6049;
const STARTUP_TIMEOUT_MS = 120000;
const OWNER_RETRY_INTERVAL_MS = 500;
const NONE_OWNER_MAX_RETRIES = 2;
const NONE_OWNER_RETRY_INTERVAL_MS = 50;
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const WARMUP_TIMEOUT_MS = 5000;
const FLOAT32_BYTES_PER_SECOND = 16000 * 4;
const PCM16_BYTES_PER_SECOND = 16000 * 2;
const MAX_STDERR_BUFFER_CHARS = 8192;

function waitOrAbort(ms, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class ParakeetCoreMlServer {
  constructor() {
    this.process = null;
    this.port = null;
    this.takenPort = null;
    this.ready = false;
    this.modelName = null;
    this.modelDir = null;
    this.startupPromise = null;
    this.starting = null;
    this.stoppingPromise = null;
    this.stopController = new AbortController();
    this.activeTranscriptions = new Set();
    this.healthCheckInterval = null;
    this.cachedBinaryPath = null;
    this.httpAgent = null;
    this._warmingUp = false;
    // ANE actor inside parakeet-coreml serializes inference cleanly.
    this.maxConcurrentDecodes = 1;
  }

  _getHttpAgent() {
    if (!this.httpAgent) {
      this.httpAgent = new http.Agent({
        keepAlive: true,
        maxSockets: 2,
        keepAliveMsecs: 1000,
        timeout: 30000,
      });
    }
    return this.httpAgent;
  }

  _destroyHttpAgent() {
    if (this.httpAgent) {
      this.httpAgent.destroy();
      this.httpAgent = null;
    }
  }

  getBinaryPath() {
    if (!isAppleSiliconMac()) return null;
    if (this.cachedBinaryPath && fs.existsSync(this.cachedBinaryPath)) {
      return this.cachedBinaryPath;
    }
    const resolved = resolveBinaryPath("parakeet-coreml-darwin-arm64");
    if (resolved) this.cachedBinaryPath = resolved;
    return resolved;
  }

  isAvailable() {
    return this.getBinaryPath() !== null;
  }

  get stopSignal() {
    return this.stopController.signal;
  }

  reserveTranscription() {
    const release = () => this.activeTranscriptions.delete(release);
    this.activeTranscriptions.add(release);
    return release;
  }

  async start(modelName, coreMlDir) {
    const stopSignal = this.stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () =>
        this._policyAllowedStart(modelName, coreMlDir, localModelOperationSignal(this, stopSignal)),
      { onAbort: () => !stopSignal.aborted && this.stop() }
    );
  }

  async _policyAllowedStart(modelName, coreMlDir, stopSignal) {
    while (this.startupPromise || this.stoppingPromise) {
      if (this.stoppingPromise) {
        await this.stoppingPromise;
      }
      if (stopSignal.aborted) {
        throw createAbortError("Parakeet CoreML server stopped");
      }
      if (
        this.startupPromise &&
        this.starting?.modelName === modelName &&
        this.starting?.modelDir === coreMlDir &&
        !this.starting?.stopSignal?.aborted
      ) {
        return this.startupPromise;
      }
      if (this.startupPromise) {
        await this.startupPromise.catch(() => {});
      }
    }

    if (stopSignal.aborted) {
      throw createAbortError("Parakeet CoreML server stopped");
    }

    if (this.ready && this.modelName === modelName && this.modelDir === coreMlDir) {
      return true;
    }

    this.starting = { modelName, modelDir: coreMlDir, stopSignal };
    this.startupPromise = (async () => {
      try {
        if (this.process) {
          await this._stopProcess();
          stopSignal.throwIfAborted();
        }
        await this._doStart(modelName, coreMlDir, stopSignal);
        return true;
      } finally {
        this.startupPromise = null;
        this.starting = null;
      }
    })();

    return this.startupPromise;
  }

  async _doStart(modelName, coreMlDir, stopSignal) {
    const binaryPath = this.getBinaryPath();
    if (!binaryPath) throw new Error("parakeet-coreml-darwin-arm64 binary not found");
    if (!fs.existsSync(coreMlDir)) {
      throw new Error(`CoreML model directory not found: ${coreMlDir}`);
    }

    const spec = getCoreMlModelSpec(modelName);
    if (!spec) {
      throw new Error(`No CoreML spec registered for model "${modelName}"`);
    }

    const port = await findAvailablePort(PORT_RANGE_START, PORT_RANGE_END, {
      startAfter: this.takenPort,
    });
    stopSignal.throwIfAborted();
    assertLocalModelOperation(this);

    this.port = port;
    this.modelName = modelName;
    this.modelDir = coreMlDir;

    const args = [
      "--model-dir",
      coreMlDir,
      "--version",
      spec.version,
      "--precision",
      spec.precision || "int8",
      "--port",
      String(port),
    ];

    debugLogger.debug("Starting parakeet CoreML/ANE server", { port, modelName, args });

    const child = spawn(binaryPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      cwd: getSafeTempDir(),
      detached: true,
    });
    this.process = child;
    sidecarPidFile.write("parakeet-coreml", child.pid);

    let stderrBuffer = "";
    let exitCode = null;
    let readyResolve = null;
    const readyFromStderr = new Promise((resolve) => {
      readyResolve = resolve;
    });

    child.stderr.on("data", (data) => {
      const text = data.toString();
      stderrBuffer = (stderrBuffer + text).slice(-MAX_STDERR_BUFFER_CHARS);
      debugLogger.debug("parakeet-coreml stderr", { data: text.trim() });
      if (stderrBuffer.includes("Listening on:")) {
        readyResolve(true);
      }
    });

    child.on("exit", (code, signal) => {
      exitCode = code ?? signal;
      if (this.process === child) {
        this.ready = false;
        this.process = null;
        this._clearHealthCheck();
        this._destroyHttpAgent();
        sidecarPidFile.clear("parakeet-coreml");
      }
      readyResolve(false);
    });

    const startTime = Date.now();
    let startupTimer = null;
    let onStopAbort = null;
    try {
      const listening = await Promise.race([
        readyFromStderr,
        new Promise((_, reject) => {
          startupTimer = setTimeout(
            () =>
              reject(new Error(`parakeet-coreml startup timed out after ${STARTUP_TIMEOUT_MS}ms`)),
            STARTUP_TIMEOUT_MS
          );
          startupTimer.unref?.();
        }),
        new Promise((_, reject) => {
          if (stopSignal.aborted) {
            reject(createAbortError("Parakeet CoreML startup cancelled"));
            return;
          }
          onStopAbort = () => reject(createAbortError("Parakeet CoreML startup cancelled"));
          stopSignal.addEventListener("abort", onStopAbort, { once: true });
        }),
      ]);

      if (!listening || exitCode !== null) {
        throw new Error(
          `parakeet-coreml exited during startup (code=${exitCode}): ${stderrBuffer.slice(-500)}`
        );
      }

      stopSignal.throwIfAborted();
      const healthy = await this._checkHealth();
      stopSignal.throwIfAborted();
      if (!healthy) {
        throw new Error("parakeet-coreml failed initial /health check");
      }

      let owner = await this._checkPortOwner(child);
      stopSignal.throwIfAborted();
      let unknownChecks = owner === "unknown" ? 1 : 0;
      let noneRetries = 0;
      while (
        this.process === child &&
        this.port === port &&
        isLiveChild(child) &&
        ((owner === "unknown" &&
          unknownChecks < MAX_UNKNOWN_OWNER_CHECKS &&
          Date.now() - startTime + OWNER_RETRY_INTERVAL_MS < STARTUP_TIMEOUT_MS) ||
          (owner === "none" &&
            noneRetries < NONE_OWNER_MAX_RETRIES &&
            Date.now() - startTime + NONE_OWNER_RETRY_INTERVAL_MS < STARTUP_TIMEOUT_MS))
      ) {
        const retryDelay =
          owner === "unknown" ? OWNER_RETRY_INTERVAL_MS : NONE_OWNER_RETRY_INTERVAL_MS;
        if (owner === "none") noneRetries++;
        await waitOrAbort(retryDelay, stopSignal);
        if (this.process !== child || this.port !== port || !isLiveChild(child)) break;
        if (!(await this._checkHealth())) {
          throw new Error("parakeet-coreml failed initial /health check");
        }
        stopSignal.throwIfAborted();
        owner = await this._checkPortOwner(child);
        stopSignal.throwIfAborted();
        if (owner === "unknown") unknownChecks++;
      }

      if (this.process !== child || this.port !== port || !isLiveChild(child)) {
        throw new Error(
          `parakeet-coreml exited during startup (code=${exitCode}): ${stderrBuffer.slice(-500)}`
        );
      }
      if (owner === "other") {
        this.takenPort = port;
        throw Object.assign(
          new Error(`another process is listening on parakeet-coreml's port ${port}`),
          { portConflict: true }
        );
      }
      if (owner === "none") {
        throw new Error(`parakeet-coreml reported ready but nothing listens on port ${port}`);
      }
      if (owner === "unknown" || owner === "unavailable") {
        warnPortOwnerUnchecked(debugLogger, "parakeet-coreml", port, owner);
      }

      this.ready = true;
      this._startHealthCheck();
      debugLogger.info("parakeet CoreML/ANE server ready", {
        port: this.port,
        modelName,
        version: spec.version,
      });
    } catch (error) {
      if (this.process === child) {
        this.process = null;
        this.ready = false;
        this.port = null;
        this._destroyHttpAgent();
        await this._killProcess(child);
      } else if (exitCode === null && !stopSignal.aborted) {
        await this._killProcess(child);
      }
      if (!isLocalModelPolicyRefusal(error)) {
        debugLogger.warn("parakeet CoreML server failed to start", {
          modelName,
          error: error.message,
        });
      }
      throw error;
    } finally {
      clearTimeout(startupTimer);
      if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
    }
  }

  _checkPortOwner(child = this.process) {
    if (!child || this.process !== child) return Promise.resolve("none");
    return getPortListenerOwnership(this.port, child.pid);
  }

  _checkHealth() {
    if (!this.port) return Promise.resolve(false);
    return new Promise((resolve) => {
      const req = http.get(
        {
          host: "127.0.0.1",
          port: this.port,
          path: "/health",
          timeout: HEALTH_CHECK_TIMEOUT_MS,
          agent: false,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  _startHealthCheck() {
    this._clearHealthCheck();
    this.healthCheckInterval = setInterval(async () => {
      if (!this.ready || !this.process || this.activeTranscriptions.size > 0) return;
      const ok = await this._checkHealth();
      if (!ok && this.activeTranscriptions.size === 0) {
        debugLogger.warn("parakeet-coreml health check failed; marking not ready");
        this.ready = false;
      }
    }, HEALTH_CHECK_INTERVAL_MS);
    this.healthCheckInterval.unref?.();
  }

  _clearHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  _buildTranscribePath({
    language,
    includeTimings = true,
    session,
    closeSession = false,
    cacheOnly = false,
  } = {}) {
    const params = new URLSearchParams();
    if (language) params.set("language", language);
    if (includeTimings === false) params.set("timings", "0");
    if (session) params.set("session", session);
    if (closeSession) params.set("closeSession", "1");
    if (cacheOnly) params.set("cacheOnly", "1");
    const qs = params.toString();
    return qs ? `/transcribe?${qs}` : "/transcribe";
  }

  _postTranscribe(requestPath, payloadBuffer, contentType, timeoutMs, signal, allowRetry = true) {
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let responseStarted = false;
      let onAbort;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(value);
      };

      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.port,
          path: requestPath,
          method: "POST",
          timeout: timeoutMs,
          agent: this._getHttpAgent(),
          headers: {
            "Content-Type": contentType,
            "Content-Length": payloadBuffer.length,
          },
        },
        (res) => {
          responseStarted = true;
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            const raw = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode !== 200) {
              finish(new Error(`parakeet-coreml returned HTTP ${res.statusCode}: ${raw}`));
              return;
            }
            try {
              const parsed = JSON.parse(raw);
              const tokenTimings =
                Array.isArray(parsed.tokenTimings) && parsed.tokenTimings.length > 0
                  ? parsed.tokenTimings
                  : undefined;
              finish(null, {
                text: typeof parsed.text === "string" ? parsed.text : "",
                elapsed: parsed.processingMs ?? Date.now() - startedAt,
                ...(tokenTimings ? { tokenTimings } : {}),
              });
            } catch (parseErr) {
              finish(new Error(`Invalid JSON from parakeet-coreml: ${parseErr.message}`));
            }
          });
          res.on("error", (err) => finish(err));
          res.on("close", () => {
            if (!res.complete) {
              finish(new Error("parakeet-coreml response closed prematurely"));
            }
          });
        }
      );

      onAbort = () => {
        finish(createAbortError("Parakeet CoreML transcription cancelled"));
        req.destroy();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (err) => {
        if (settled) return;
        if (
          allowRetry &&
          !responseStarted &&
          req.reusedSocket &&
          !signal?.aborted &&
          this.ready &&
          this.port &&
          (err?.code === "ECONNRESET" || err?.code === "EPIPE")
        ) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          this._postTranscribe(requestPath, payloadBuffer, contentType, timeoutMs, signal, false)
            .then(resolve)
            .catch(reject);
          return;
        }
        finish(err);
      });
      req.on("timeout", () => {
        finish(new Error(`parakeet-coreml transcription timed out after ${timeoutMs}ms`));
        req.destroy();
      });

      req.end(payloadBuffer);
    });
  }

  _preparePayload(input, signal) {
    if (!this.ready || !this.port) {
      throw new Error("parakeet CoreML server is not ready");
    }
    if (signal?.aborted) {
      throw createAbortError("Parakeet CoreML transcription cancelled");
    }
    return Buffer.isBuffer(input)
      ? input
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }

  async transcribe(float32Samples, _sampleRate = 16000, options = {}) {
    const pcmBuffer = this._preparePayload(float32Samples, options.signal);
    const timeoutMs = computeTranscriptionTimeoutMs(pcmBuffer.length / FLOAT32_BYTES_PER_SECOND);
    return this._postTranscribe(
      this._buildTranscribePath(options),
      pcmBuffer,
      "application/octet-stream",
      timeoutMs,
      options.signal
    );
  }

  async transcribeWav(wavBuffer, options = {}) {
    const body = this._preparePayload(wavBuffer, options.signal);
    const timeoutMs = computeTranscriptionTimeoutMs(
      Math.max(0, body.length - 44) / PCM16_BYTES_PER_SECOND
    );
    return this._postTranscribe(
      this._buildTranscribePath(options),
      body,
      "audio/wav",
      timeoutMs,
      options.signal
    );
  }

  warmUp() {
    if (!this.ready || !this.port || this.activeTranscriptions.size > 0 || this._warmingUp) {
      return Promise.resolve(false);
    }
    this._warmingUp = true;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        this._warmingUp = false;
        resolve(ok);
      };
      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.port,
          path: "/warmup",
          method: "POST",
          timeout: WARMUP_TIMEOUT_MS,
          agent: this._getHttpAgent(),
          headers: {
            "Content-Length": 0,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => done(res.statusCode === 200));
          res.on("error", () => done(false));
          res.on("close", () => {
            if (!res.complete) done(false);
          });
        }
      );
      req.on("error", () => done(false));
      req.on("timeout", () => {
        done(false);
        req.destroy();
      });
      req.end();
    });
  }

  async _killProcess(child) {
    if (!child) return;
    try {
      await gracefulStopProcess(child);
    } finally {
      sidecarPidFile.clear("parakeet-coreml");
    }
  }

  async reload(modelName, coreMlDir) {
    const stopSignal = this.stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () =>
        this._policyAllowedReload(
          modelName,
          coreMlDir,
          localModelOperationSignal(this, stopSignal)
        ),
      { onAbort: () => !stopSignal.aborted && this.stop() }
    );
  }

  async _policyAllowedReload(modelName, coreMlDir, stopSignal) {
    if (stopSignal.aborted) {
      throw createAbortError("Parakeet CoreML server stopped");
    }
    if (this.stoppingPromise || this.startupPromise || this.activeTranscriptions.size > 0) {
      return false;
    }
    if (!this.ready || this.modelName !== modelName) {
      return false;
    }

    this.starting = { modelName, modelDir: coreMlDir };
    this.startupPromise = (async () => {
      try {
        await this._stopProcess();
        stopSignal.throwIfAborted();
        await this._doStart(modelName, coreMlDir, stopSignal);
        return true;
      } finally {
        this.startupPromise = null;
        this.starting = null;
      }
    })();

    return this.startupPromise;
  }

  async _stopProcess() {
    this._clearHealthCheck();
    this._destroyHttpAgent();
    const proc = this.process;
    this.process = null;
    this.ready = false;
    this.port = null;
    this.modelName = null;
    this.modelDir = null;
    await this._killProcess(proc);
  }

  async stop() {
    if (this.stoppingPromise) return this.stoppingPromise;
    const startup = this.startupPromise;
    this.stopController.abort(createAbortError("parakeet-coreml server stopped"));
    this.stopController = new AbortController();
    this.activeTranscriptions.clear();

    this.stoppingPromise = (async () => {
      try {
        await this._stopProcess();
      } finally {
        this.stoppingPromise = null;
      }
    })();
    await this.stoppingPromise;
    await startup?.catch(() => {});
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      running: this.ready && this.process !== null,
      starting: this.startupPromise !== null,
      port: this.port,
      modelName: this.modelName || this.starting?.modelName || null,
      backend: "coreml-ane",
    };
  }
}

module.exports = ParakeetCoreMlServer;
