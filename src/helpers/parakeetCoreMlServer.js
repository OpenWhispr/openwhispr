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
const { getSafeTempDir } = require("./safeTempDir");
const { createAbortError } = require("./abortError");
const sidecarPidFile = require("./sidecarPidFile");
const {
  computeTranscriptionTimeoutMs,
  TRANSCRIPTION_TIMEOUT_FLOOR_MS,
} = require("./transcriptionTimeout");
const { isAppleSiliconMac, getCoreMlModelSpec } = require("./parakeetCoreMlCatalog");

// Distinct port range from sherpa-onnx WS server (6006-6029).
const PORT_RANGE_START = 6030;
const PORT_RANGE_END = 6049;
const STARTUP_TIMEOUT_MS = 120000; // First CoreML ANE compilation can take several seconds.
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const FLOAT32_BYTES_PER_SECOND = 16000 * 4;

class ParakeetCoreMlServer {
  constructor() {
    this.process = null;
    this.port = null;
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
    // ANE actor inside parakeet-coreml serializes inference cleanly.
    this.maxConcurrentDecodes = 1;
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

  async start(modelName, coreMlDir, { transcription } = {}) {
    const stopSignal = this.stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () =>
        this._policyAllowedStart(
          modelName,
          coreMlDir,
          localModelOperationSignal(this, stopSignal),
          transcription
        ),
      { onAbort: () => !stopSignal.aborted && this.stop() }
    );
  }

  async _policyAllowedStart(modelName, coreMlDir, stopSignal, transcription) {
    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (stopSignal.aborted) {
      throw createAbortError("Parakeet CoreML server stopped");
    }

    if (this.ready && this.modelName === modelName && this.modelDir === coreMlDir) {
      return true;
    }

    if (this.startupPromise) {
      if (this.starting?.modelName === modelName && this.starting?.modelDir === coreMlDir) {
        return this.startupPromise;
      }
      await this.startupPromise.catch(() => {});
    }

    if (this.process) {
      await this.stop({ excludeTranscription: transcription });
    }

    this.starting = { modelName, modelDir: coreMlDir };
    this.startupPromise = (async () => {
      try {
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

    const port = await findAvailablePort(PORT_RANGE_START, PORT_RANGE_END);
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
      stdio: ["ignore", "pipe", "pipe"],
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
      stderrBuffer += text;
      debugLogger.debug("parakeet-coreml stderr", { data: text.trim() });
      if (text.includes("Listening on:")) {
        readyResolve(true);
      }
    });

    child.on("exit", (code, signal) => {
      exitCode = code ?? signal;
      if (this.process === child) {
        this.ready = false;
        this.process = null;
        this._clearHealthCheck();
      }
      readyResolve(false);
    });

    try {
      const listening = await Promise.race([
        readyFromStderr,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () =>
              reject(new Error(`parakeet-coreml startup timed out after ${STARTUP_TIMEOUT_MS}ms`)),
            STARTUP_TIMEOUT_MS
          );
          timer.unref?.();
        }),
        new Promise((_, reject) => {
          if (stopSignal.aborted) {
            reject(createAbortError("Parakeet CoreML startup cancelled"));
            return;
          }
          stopSignal.addEventListener(
            "abort",
            () => reject(createAbortError("Parakeet CoreML startup cancelled")),
            { once: true }
          );
        }),
      ]);

      if (!listening || exitCode !== null) {
        throw new Error(
          `parakeet-coreml exited during startup (code=${exitCode}): ${stderrBuffer.slice(-500)}`
        );
      }

      const healthy = await this._checkHealth();
      if (!healthy) {
        throw new Error("parakeet-coreml failed initial /health check");
      }

      this.ready = true;
      this._startHealthCheck();
      debugLogger.info("parakeet CoreML/ANE server ready", {
        port: this.port,
        modelName,
        version: spec.version,
      });
    } catch (error) {
      await this._killProcess(child);
      if (this.process === child) {
        this.process = null;
        this.ready = false;
        this.port = null;
      }
      if (!isLocalModelPolicyRefusal(error)) {
        debugLogger.warn("parakeet CoreML server failed to start", {
          modelName,
          error: error.message,
        });
      }
      throw error;
    }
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
      if (!this.ready || !this.process) return;
      const ok = await this._checkHealth();
      if (!ok) {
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

  async transcribe(float32Samples, _sampleRate = 16000, { signal, language } = {}) {
    if (!this.ready || !this.port) {
      throw new Error("parakeet CoreML server is not ready");
    }
    if (signal?.aborted) {
      throw createAbortError("Parakeet CoreML transcription cancelled");
    }

    const pcmBuffer = Buffer.isBuffer(float32Samples)
      ? float32Samples
      : Buffer.from(float32Samples.buffer, float32Samples.byteOffset, float32Samples.byteLength);

    const audioSeconds = pcmBuffer.length / FLOAT32_BYTES_PER_SECOND;
    const timeoutMs = Math.max(
      TRANSCRIPTION_TIMEOUT_FLOOR_MS,
      computeTranscriptionTimeoutMs(audioSeconds)
    );

    const query = language ? `?language=${encodeURIComponent(language)}` : "";
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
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
          path: `/transcribe${query}`,
          method: "POST",
          timeout: timeoutMs,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": pcmBuffer.length,
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode !== 200) {
              finish(new Error(`parakeet-coreml returned HTTP ${res.statusCode}: ${raw}`));
              return;
            }
            try {
              const parsed = JSON.parse(raw);
              finish(null, {
                text: typeof parsed.text === "string" ? parsed.text : "",
                elapsed: parsed.processingMs ?? Date.now() - startedAt,
              });
            } catch (parseErr) {
              finish(new Error(`Invalid JSON from parakeet-coreml: ${parseErr.message}`));
            }
          });
        }
      );

      const onAbort = () => {
        req.destroy();
        finish(createAbortError("Parakeet CoreML transcription cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (err) => finish(err));
      req.on("timeout", () => {
        req.destroy();
        finish(new Error(`parakeet-coreml transcription timed out after ${timeoutMs}ms`));
      });

      req.end(pcmBuffer);
    });
  }

  async _killProcess(child) {
    if (!child) return;
    await gracefulStopProcess(child, { label: "parakeet-coreml" });
    sidecarPidFile.remove("parakeet-coreml");
  }

  async stop() {
    if (this.stoppingPromise) return this.stoppingPromise;
    this.stopController.abort();
    this.stopController = new AbortController();
    this._clearHealthCheck();
    const proc = this.process;
    this.process = null;
    this.ready = false;
    this.port = null;
    this.modelName = null;
    this.modelDir = null;

    this.stoppingPromise = (async () => {
      try {
        await this._killProcess(proc);
      } finally {
        this.stoppingPromise = null;
      }
    })();
    return this.stoppingPromise;
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      running: this.ready && this.process !== null,
      port: this.port,
      modelName: this.modelName,
      backend: "coreml-ane",
    };
  }
}

module.exports = ParakeetCoreMlServer;
