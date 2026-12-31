const {
  runLocalModelOperation,
  assertLocalModelOperation,
  localModelOperationSignal,
} = require("./localModelPolicyGate");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const debugLogger = require("./debugLogger");
const { lowerWindowsInferencePriority } = require("./windowsInferencePriority");
const { killProcess } = require("../utils/process");
const { findAvailablePort, getAvailableParallelism } = require("../utils/serverUtils");
const { app } = require("electron");
const sidecarPidFile = require("./sidecarPidFile");
const {
  BIN_SUBDIR: LLAMA_VULKAN_BIN_SUBDIR,
  hasRequiredLlamaVulkanLibraries,
} = require("./llamaVulkanManager");
const { LLAMA_SERVER_BIN_SUBDIR } = require("./llamaCppRelease");
const { BASELINE_CONTEXT_SIZE } = require("./llamaContextPolicy");
const {
  LLAMA_GPU_FAILURE_KEYS,
  describeExitCode,
  describeLaunchError,
  extractWhisperGpuFailureReason,
  formatExitCode,
  isWindowsCodeIntegrityExitCode,
} = require("./whisperGpuFailureReason");
const {
  MAX_UNKNOWN_OWNER_CHECKS,
  getPortListenerOwnership,
  isLiveChild,
  waitForChildClose,
  warnPortOwnerUnchecked,
} = require("../utils/portListenerOwner");

// Range kept clear of cliBridge (8200-8219) to avoid port-bind collisions.
const PORT_RANGE_START = 8221;
const PORT_RANGE_END = 8240;
const STARTUP_TIMEOUT_MS = 120000;
const VULKAN_STARTUP_TIMEOUT_MS = 120000;
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const STARTUP_POLL_INTERVAL_MS = 500;
const CHILD_CLOSE_WAIT_MS = 1000;
const HEALTH_CHECK_FAILURE_THRESHOLD = 3;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
// A restart waits this long for an answer in progress, unless the caller says otherwise.
const DEFAULT_BUSY_WAIT_MS = 60000;
const BUSY_WAIT_POLL_MS = 200;
const MIN_SLOTS_READ_MS = 250;
// How long a caller told "ready" has to get its request to the server. /slots
// reads idle until then, and streaming chat connects from the renderer.
const HANDOFF_GRACE_MS = 1000;
const SLOTS_UNANSWERED = Symbol("slots-unanswered");
const DEFAULT_CONTEXT_SIZE = 4096;
const PREFLIGHT_TIMEOUT_MS = 10000;
const DEFAULT_THREADS = 4;

// LLAMA_CPU_THREADS: unset or invalid keeps 4, 0 leaves the count to llama.cpp,
// and N is capped at the logical CPU count. See #2808.
function resolveLlamaThreads(value = process.env.LLAMA_CPU_THREADS) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) return DEFAULT_THREADS;
  return Math.min(Number(normalized), getAvailableParallelism());
}

// A cold tool prefix on a four-thread Windows CPU can take over 40 seconds.
const CONTROL_PREFILL_TIMEOUT_MS = 60000;
const SLOT_POLL_INTERVAL_MS = 1000;

// Self-speculative prompt-lookup decoding for copy-heavy workloads (dictation
// cleanup copies ~80-90% of input tokens verbatim). Uses no extra weights or
// disk files, produces bit-exact greedy outputs, stays fast on non-copy chat,
// and falls back cleanly if an older llama-server binary rejects --spec-type.
const PROMPT_LOOKUP_ARGS = ["--spec-type", "ngram-cache", "--spec-draft-n-max", "32"];

function portTakenError(port) {
  const error = new Error(`another process is listening on llama-server's port ${port}`);
  error.portTaken = true;
  return error;
}

/** Replace an option without mutating the arguments shared by fallback attempts. */
function withOption(args, option, value) {
  const index = args.indexOf(option);
  if (index === -1) return args;
  const copy = [...args];
  copy[index + 1] = String(value);
  return copy;
}

function resolveDraftSpecType(options) {
  if (!options?.draftModelPath) return null;
  return options.draftSpecType === "draft-dflash" ? "draft-dflash" : "draft-mtp";
}

function resolveSpeculativePromptLookup(options, draftSpecType) {
  return Boolean(
    options?.speculativePromptLookup &&
    (!options?.draftModelPath || draftSpecType === "draft-dflash")
  );
}

// Whether a server started with `server`'s settings can take `request` without
// a restart: the same model and drafter, and a context at least as large. The context
// only grows, so a short request never shrinks a window a long one opened.
function servesRequest(server, request) {
  return (
    server.modelPath === request.modelPath &&
    server.draftModelPath === request.draftModelPath &&
    resolveDraftSpecType(server) === resolveDraftSpecType(request) &&
    Boolean(server.speculativePromptLookup) === Boolean(request.speculativePromptLookup) &&
    request.contextSize <= (server.contextSize || 0)
  );
}

function modelBusyError() {
  return Object.assign(new Error("The local model is still working on another request."), {
    code: "LOCAL_MODEL_BUSY",
  });
}

function cancelledError() {
  return Object.assign(new Error("cancelled"), { code: "LOCAL_MODEL_CANCELLED" });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * llama-server reports a prompt that overflows the context as a 400 whose body
 * is a JSON blob. Surfacing that verbatim is how customers ended up reading
 * llama.cpp internals in a toast (#2142), so it becomes a typed error carrying
 * the two numbers callers actually need.
 */
function buildResponseError(statusCode, body) {
  if (statusCode === 400) {
    try {
      const parsed = JSON.parse(body)?.error;
      const isOverflow =
        parsed?.type === "exceed_context_size_error" ||
        /exceeds the available context size/i.test(parsed?.message || "");

      if (isOverflow) {
        const neededTokens = Number(parsed.n_prompt_tokens) || null;
        const maxContextTokens = Number(parsed.n_ctx) || null;
        const error = new Error(
          neededTokens && maxContextTokens
            ? `The request needs ${neededTokens} tokens of context but the model is running with ${maxContextTokens}.`
            : "The request is longer than the context this model is running with."
        );
        error.code = "CONTEXT_TOO_LARGE";
        error.neededTokens = neededTokens;
        error.maxContextTokens = maxContextTokens;
        return error;
      }
    } catch {
      // Not JSON, or not the shape we expect: fall through to the generic error.
    }
  }

  return new Error(`llama-server returned status ${statusCode}: ${body}`);
}

class LlamaServerManager {
  constructor() {
    this.keepResident = false;
    this.dictationModelPath = null;
    this.process = null;
    this.port = null;
    this.ready = false;
    this.activeRequest = null;
    this.prewarmRequest = null;
    this.httpAgent = null;
    this.warmedPromptKey = null;
    // Prompt measurement happens before the request is visible in /slots.
    this.inferenceReservations = new Set();
    this.modelPath = null;
    // draftModelPath is the REQUESTED drafter (stable across identical requests, drives
    // the start() restart check); activeDraftModelPath is the one that actually loaded.
    this.draftModelPath = null;
    this.draftSpecType = null;
    this.activeDraftModelPath = null;
    this.speculativePromptLookup = false;
    this.activeSpeculativePromptLookup = false;
    // The context that actually loaded, which the GPU ladder may step down
    // below the requested one.
    this.activeContextSize = null;
    // The context the running server was started with. Grows on demand and is
    // only reset by stop(), so a short request cannot shrink a window a long
    // one just paid to open. See #2142.
    this.contextSize = null;
    this.startupPromise = null;
    // What the in-flight startup was asked for, so start() can tell whether
    // joining it would serve another caller's request.
    this.startingRequest = null;
    this.stopPromise = null;
    // A stop can finish while a port scan is pending and there is no child yet.
    this.stopGeneration = 0;
    // The last port another process was found listening on (see findAvailablePort)
    this.takenPort = null;
    this.deferredStop = null;
    this.handoffUntil = 0;
    // Counts handoffs, so a /slots read can tell one happened while it was out.
    this.handoffs = 0;
    this.healthCheckInterval = null;
    this.healthCheckFailures = 0;
    this.cachedServerBinaryPaths = null;
    this.activeBackend = null;
    this.gpuFallbackFailed = process.env[LLAMA_GPU_FAILURE_KEYS.failed] === "true";
    this.gpuFallbackReason = this.gpuFallbackFailed
      ? process.env[LLAMA_GPU_FAILURE_KEYS.reason] || null
      : null;
    this.onGpuFallback = null;
    this.idleTimer = null;
  }

  getServerBinaryPaths() {
    if (this.cachedServerBinaryPaths) return this.cachedServerBinaryPaths;

    const platform = process.platform;
    const arch = process.arch;
    const platformArch = `${platform}-${arch}`;
    const ext = platform === "win32" ? ".exe" : "";

    const resolveBinary = (name) => {
      const candidates = [];
      if (process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, "bin", LLAMA_SERVER_BIN_SUBDIR, name));
      }
      candidates.push(
        path.join(__dirname, "..", "..", "resources", "bin", LLAMA_SERVER_BIN_SUBDIR, name)
      );

      for (const candidate of candidates) {
        try {
          if (fs.existsSync(candidate)) {
            fs.statSync(candidate);
            return candidate;
          }
        } catch {
          // Can't access binary
        }
      }
      return null;
    };

    let paths;

    if (platform === "darwin") {
      const defaultBin =
        resolveBinary(`llama-server-${platformArch}`) || resolveBinary(`llama-server${ext}`);
      paths = defaultBin ? { default: defaultBin } : {};
    } else {
      const vulkanEnabled = (process.env.LLAMA_VULKAN_ENABLED || "").toLowerCase() !== "false";
      const vulkanName = `llama-server-vulkan${ext}`;
      let vulkanBin = null;
      if (vulkanEnabled) {
        try {
          // Installed by LlamaVulkanManager into its own pack directory
          const vulkanDir = path.join(app.getPath("userData"), "bin", LLAMA_VULKAN_BIN_SUBDIR);
          const vulkanPath = path.join(vulkanDir, vulkanName);
          if (fs.existsSync(vulkanPath) && hasRequiredLlamaVulkanLibraries(vulkanDir)) {
            vulkanBin = vulkanPath;
          }
        } catch {}
      }

      const cpuBin =
        resolveBinary(`llama-server-${platformArch}-cpu${ext}`) ||
        resolveBinary(`llama-server-${platformArch}${ext}`) ||
        resolveBinary(`llama-server${ext}`);

      paths = {};
      if (vulkanBin) paths.vulkan = vulkanBin;
      if (cpuBin) paths.cpu = cpuBin;
    }

    // Only cache hits: a miss may be transient (binary downloaded after
    // startup), and caching it would require an app restart to recover.
    if (Object.keys(paths).length > 0) {
      this.cachedServerBinaryPaths = paths;
    } else if (app && !app.isPackaged && !this.warnedMissingDevBinary) {
      // A checkout from before bin/llama still has llama-server in bin itself
      this.warnedMissingDevBinary = true;
      debugLogger.warn(
        `llama-server not found in resources/bin/${LLAMA_SERVER_BIN_SUBDIR}; run npm run download:llama-server`
      );
    }
    return paths;
  }

  isAvailable() {
    const paths = this.getServerBinaryPaths();
    return Object.keys(paths).length > 0;
  }

  async findAvailablePort() {
    // A listener on one specific address can pass the bind probes, so the scan
    // starts past the port last found taken and comes back to it only last.
    return findAvailablePort(PORT_RANGE_START, PORT_RANGE_END, { startAfter: this.takenPort });
  }

  async start(modelPath, options = {}) {
    return runLocalModelOperation(
      this,
      "llm",
      this.localModelIdForPath?.(modelPath),
      // A revoked model ends its own wait through the lease's signal. The start
      // may be waiting behind another model's answer, so the server is stopped
      // only when it is, or is becoming, the revoked model.
      () =>
        this._policyAllowedStart(modelPath, {
          ...options,
          signal: localModelOperationSignal(this, options.signal),
        }),
      { onAbort: () => this.stopIfServing(modelPath) }
    );
  }

  stopIfServing(modelPath) {
    if (this.modelPath === modelPath || this.startingRequest?.modelPath === modelPath) {
      return this.stop();
    }
  }

  _handOff() {
    this.cancelPrewarmPrompt();
    this.handoffUntil = Date.now() + HANDOFF_GRACE_MS;
    this.handoffs += 1;
  }

  async withInferenceReservation(signal, run) {
    const controller = new AbortController();
    const reservation = {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      acquire: (modelPath) => {
        if (!this.ready || this.modelPath !== modelPath) throw cancelledError();
        this.cancelPrewarmPrompt();
        this.inferenceReservations.add(controller);
      },
      release: () => this.inferenceReservations.delete(controller),
    };
    try {
      return await run(reservation);
    } finally {
      reservation.release();
    }
  }

  _cancelReservedInferences() {
    for (const controller of this.inferenceReservations) controller.abort(cancelledError());
    this.inferenceReservations.clear();
  }

  async _policyAllowedStart(modelPath, options = {}) {
    if (this.stopPromise) await this.stopPromise;

    const draftSpecType = resolveDraftSpecType(options);
    const request = {
      modelPath,
      foreground: !options.prewarm,
      // A change in drafter or prompt-lookup mode for the same model must still
      // restart the server so the new speculative-decoding flags take effect.
      draftModelPath: options.draftModelPath || null,
      draftSpecType,
      speculativePromptLookup: resolveSpeculativePromptLookup(options, draftSpecType),
      contextSize: options.contextSize || DEFAULT_CONTEXT_SIZE,
    };

    const speculative = options.prewarm === "dictation" || options.prewarm === "control";
    const busyWaitMs = options.busyWaitMs ?? DEFAULT_BUSY_WAIT_MS;
    let busyDeadline = Date.now() + busyWaitMs;
    // A caller that gives up during the wait must not still swap the model in.
    const { signal } = options;

    for (;;) {
      if (signal?.aborted) throw cancelledError();
      if (options.prewarm === "control" && (this.deferredStop || this.dictationModelPath))
        throw modelBusyError();
      // Serialize with any in-flight startup; join it only when it will serve
      // this request. Callers record the model they asked for as loaded once
      // this resolves, so it must never resolve on a startup for another one.
      while (this.startupPromise) {
        const starting = this.startingRequest;
        if (servesRequest(starting, request) && !starting.preemption?.signal.aborted) {
          // A foreground caller now owns the startup and its handoff to inference.
          if (request.foreground) {
            starting.foreground = true;
            starting.preemption = null;
          }
          this.cancelDeferredStop();
          return this.startupPromise;
        }
        if (starting.preemption && (!options.prewarm || starting.preemption.signal.aborted)) {
          // A speculative load has no caller waiting for an answer. Reclaim its
          // slot without charging native process teardown to the edit's busy wait.
          starting.preemption.abort(cancelledError());
          await this._waitFor(
            this.startupPromise.catch(() => {}),
            { signal }
          );
          busyDeadline = Date.now() + busyWaitMs;
          continue;
        }
        await this._waitFor(
          this.startupPromise.catch(() => {}),
          { deadline: busyDeadline, signal }
        );
      }

      if (this.ready && servesRequest(this, request)) {
        // Streaming chat reaches the port directly and never goes through
        // inference(), so asking for the running server is its only activity.
        this.cancelDeferredStop();
        this.resetIdleTimer();
        if (request.foreground) this._handOff();
        return;
      }

      // Never swap away another scope's model for speculative work, even
      // if that model loaded while the cleanup file was being validated.
      if (speculative && this.ready) throw modelBusyError();

      // A server that failed its health check has no answer left to protect.
      if (!this.process || !this.ready) break;

      if (!options.prewarm) this.cancelPrewarmPrompt();

      // Restarting kills whatever the server is generating. The wait stays out
      // of startupPromise so the running model keeps serving meanwhile.
      const server = this.process;
      const busy = await this._waitFor(this._isBusy(busyDeadline - Date.now()), { signal });
      if (this.startupPromise || this.process !== server) continue;
      if (!busy && !this.inferenceReservations.size) break;
      const remaining = busyDeadline - Date.now();
      if (remaining <= 0) throw modelBusyError();
      await this._waitFor(sleep(Math.min(remaining, BUSY_WAIT_POLL_MS)), { signal });
    }

    request.preemption = speculative ? new AbortController() : null;
    const startupSignal = request.preemption?.signal;
    // A route change or cancelled take releases only an unclaimed startup.
    // A matching foreground request clears preemption when it joins above.
    const cancelUnclaimedStart = () => request.preemption?.abort(cancelledError());
    if (signal?.aborted) throw cancelledError();
    if (startupSignal) signal?.addEventListener("abort", cancelUnclaimedStart, { once: true });
    this.startingRequest = request;
    // Assigned before any await so waiters woken by the same startup cannot
    // both spawn.
    this.startupPromise = (async () => {
      try {
        if (this.process) await this.stop();
        // Residency may have been turned off while the old server stopped.
        this.clearIdleTimer();
        startupSignal?.throwIfAborted();
        await this._doStart(modelPath, { ...options, startupSignal });
        startupSignal?.throwIfAborted();
        // The ladder may have stepped the context down to get a GPU rung to
        // start; record what loaded, not what was asked for.
        this.contextSize = this.activeContextSize ?? request.contextSize;
        this.draftModelPath = request.draftModelPath;
        this.draftSpecType = request.draftSpecType;
        this.speculativePromptLookup = request.speculativePromptLookup;
        // An app-start warmup is non-preemptible but has no pending inference.
        // Reserve the port only if a foreground caller started or joined it.
        if (request.foreground) this._handOff();
      } catch (error) {
        if (startupSignal?.aborted) await this.stop();
        throw error;
      } finally {
        if (startupSignal) signal?.removeEventListener("abort", cancelUnclaimedStart);
        this.startupPromise = null;
        this.startingRequest = null;
      }
    })();
    return this.startupPromise;
  }

  // Settles with the promise, unless the deadline passes first (busy) or the
  // caller gives up (cancelled).
  async _waitFor(promise, { deadline = Infinity, signal } = {}) {
    if (signal?.aborted) throw cancelledError();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw modelBusyError();
    let timer;
    let onAbort;
    const interrupted = new Promise((_, reject) => {
      if (remaining !== Infinity) timer = setTimeout(() => reject(modelBusyError()), remaining);
      onAbort = () => reject(cancelledError());
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([promise, interrupted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // Whether a restart now would cut off work. A failed read says nothing, so it
  // can't hold a restart up; but llama-server answers /slots between batches, so
  // one that goes unanswered is usually still evaluating a long prompt.
  async _isBusy(budgetMs) {
    if (this.inferenceReservations.size || this.activeRequest || Date.now() < this.handoffUntil)
      return true;
    const handoffs = this.handoffs;
    const slots = await this._requestJson(
      "/slots",
      null,
      Math.min(PREFLIGHT_TIMEOUT_MS, Math.max(MIN_SLOTS_READ_MS, budgetMs)),
      SLOTS_UNANSWERED
    );
    // Work handed out while the read was out is newer than its answer.
    if (this.activeRequest || this.handoffs !== handoffs) return true;
    if (slots === SLOTS_UNANSWERED) return true;
    return Array.isArray(slots) && slots.some((slot) => slot.is_processing);
  }

  _buildBaseArgs(modelPath, port, options = {}) {
    const args = [
      "--model",
      modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      // Unset, this defaults to the model's full trained context (128K+),
      // whose KV cache can exceed total RAM with --fit disabled. See #1203.
      // Sized per request against a memory budget by llamaContextPolicy.
      "--ctx-size",
      String(options.contextSize || DEFAULT_CONTEXT_SIZE),
      "--jinja",
    ];

    const threads = options.threads ?? DEFAULT_THREADS;
    if (threads > 0) args.push("--threads", String(threads));

    // llama-server otherwise reserves 8192 MiB of host RAM for the prompt
    // cache, on top of the KV cache, which would undo the memory budget. Cap
    // it rather than disabling it: 0 forces a full re-prefill every request.
    if (options.cacheRamMiB) args.push("--cache-ram", String(options.cacheRamMiB));

    return args;
  }

  async _doStart(modelPath, options = {}) {
    const binaryPaths = this.getServerBinaryPaths();
    if (Object.keys(binaryPaths).length === 0) throw new Error("llama-server binary not found");
    if (!fs.existsSync(modelPath)) throw new Error(`Model file not found: ${modelPath}`);

    this._resetHttpState();
    const generation = this.stopGeneration;
    const port = await this.findAvailablePort();
    if (this.stopGeneration !== generation) throw cancelledError();
    this.port = port;
    this.modelPath = modelPath;
    // Store the REQUESTED drafter so start() compares against a stable value across
    // identical requests; activeDraftModelPath tracks what actually loaded (see ctor).
    this.draftModelPath = options.draftModelPath || null;
    this.draftSpecType = resolveDraftSpecType(options);
    this.activeDraftModelPath = null;
    this.speculativePromptLookup = resolveSpeculativePromptLookup(options, this.draftSpecType);
    this.activeSpeculativePromptLookup = false;

    this.activeContextSize = options.contextSize || DEFAULT_CONTEXT_SIZE;
    const baseArgs = this._buildBaseArgs(modelPath, this.port, options);

    // Speculative flags stay separate from baseArgs so the fallback path can
    // retry without them when an older binary rejects --spec-type at parse time.
    const specArgs = options.draftModelPath
      ? this.draftSpecType === "draft-dflash"
        ? [
            "--model-draft",
            options.draftModelPath,
            "--n-gpu-layers-draft",
            String(options.gpuLayers ?? 99),
            "--spec-type",
            this.speculativePromptLookup ? "draft-dflash,ngram-cache" : "draft-dflash",
            "--spec-draft-n-max",
            "16",
          ]
        : [
            "--model-draft",
            options.draftModelPath,
            "--spec-type",
            "draft-mtp",
            "--spec-draft-n-max",
            "3",
          ]
      : this.speculativePromptLookup
        ? PROMPT_LOOKUP_ARGS
        : [];

    if (process.platform === "darwin") {
      const gpuArgs = [...baseArgs, "--n-gpu-layers", String(options.gpuLayers ?? 99)];
      let usedSpec = specArgs.length > 0;
      try {
        await this._startWithBinary(
          binaryPaths.default,
          [...gpuArgs, ...specArgs],
          this._buildEnv(binaryPaths.default),
          STARTUP_TIMEOUT_MS,
          options.startupSignal
        );
      } catch (err) {
        options.startupSignal?.throwIfAborted();
        if (this.stopGeneration !== generation) throw cancelledError();
        if (err?.code === "LOCAL_MODEL_CANCELLED" || err?.portTaken) throw err;
        if (!usedSpec) throw err;
        debugLogger.warn("Metal llama-server failed with speculative flags, retrying plain", {
          error: err.message,
        });
        const nextPort = await this.findAvailablePort();
        if (this.stopGeneration !== generation) throw cancelledError();
        this.port = nextPort;
        const plainArgs = [
          ...this._buildBaseArgs(modelPath, this.port, options),
          "--n-gpu-layers",
          String(options.gpuLayers ?? 99),
        ];
        await this._startWithBinary(
          binaryPaths.default,
          plainArgs,
          this._buildEnv(binaryPaths.default),
          STARTUP_TIMEOUT_MS,
          options.startupSignal
        );
        usedSpec = false;
      }
      this.activeBackend = "metal";
      this.activeDraftModelPath = usedSpec ? this.draftModelPath : null;
      this.activeSpeculativePromptLookup = usedSpec && this.speculativePromptLookup;
    } else {
      await this._startWithGpuFallback(binaryPaths, baseArgs, options, specArgs);
    }

    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    this.startHealthCheck();
    this.resetIdleTimer();
    debugLogger.info("llama-server started successfully", {
      port: this.port,
      model: path.basename(modelPath),
      backend: this.activeBackend,
      mtp: this.activeDraftModelPath !== null,
      promptLookup: this.activeSpeculativePromptLookup,
    });
  }

  async _startWithGpuFallback(binaryPaths, baseArgs, options, draftArgs = []) {
    const generation = this.stopGeneration;
    const gpuArgs = [...baseArgs, "--n-gpu-layers", String(options.gpuLayers ?? 99)];
    const cpuArgs = baseArgs;
    const hasDraft = draftArgs.length > 0;
    const requestedContext = options.contextSize || DEFAULT_CONTEXT_SIZE;

    // Degrade ladder: GPU+MTP, then GPU alone (a live GPU beats speculation), then
    // CPU+MTP (the bundled pin normally accepts the flags), then plain CPU. The
    // no-draft rungs collapse into their twins when no drafter is declared, so a
    // drafterless start keeps today's exact single vulkan->cpu fallback.
    const rungs = [
      {
        backend: "vulkan",
        name: "Vulkan",
        binary: binaryPaths.vulkan,
        args: [...gpuArgs, ...draftArgs],
        mtp: hasDraft,
        timeout: VULKAN_STARTUP_TIMEOUT_MS,
        attemptMsg: "Attempting Vulkan backend startup",
      },
      {
        backend: "vulkan",
        name: "Vulkan",
        binary: binaryPaths.vulkan,
        args: gpuArgs,
        mtp: false,
        noDraft: true,
        timeout: VULKAN_STARTUP_TIMEOUT_MS,
        attemptMsg: "Attempting Vulkan backend startup",
      },
      // A context sized against system RAM can still be too big for a
      // discrete GPU's own memory, which the app does not probe. Halving it is
      // far cheaper than the 10-30x cost of dropping to CPU, so try that
      // first. Omitted entirely when there is nothing to step down to, so a
      // baseline start keeps today's exact ladder.
      ...(requestedContext > BASELINE_CONTEXT_SIZE && binaryPaths.vulkan
        ? [
            {
              backend: "vulkan",
              name: "Vulkan (reduced context)",
              binary: binaryPaths.vulkan,
              args: [
                ...withOption(gpuArgs, "--ctx-size", BASELINE_CONTEXT_SIZE),
                ...(!this.draftModelPath && this.speculativePromptLookup ? PROMPT_LOOKUP_ARGS : []),
              ],
              mtp: false,
              promptLookupOnly: !this.draftModelPath && this.speculativePromptLookup,
              contextSize: BASELINE_CONTEXT_SIZE,
              timeout: VULKAN_STARTUP_TIMEOUT_MS,
              attemptMsg: "Attempting Vulkan backend startup with a reduced context",
            },
          ]
        : []),
      {
        backend: "cpu",
        name: "CPU",
        binary: binaryPaths.cpu,
        args: [...cpuArgs, ...withOption(draftArgs, "--n-gpu-layers-draft", 0)],
        mtp: hasDraft,
        timeout: STARTUP_TIMEOUT_MS,
        attemptMsg: "Starting with CPU backend",
      },
      {
        backend: "cpu",
        name: "CPU",
        binary: binaryPaths.cpu,
        args: cpuArgs,
        mtp: false,
        noDraft: true,
        timeout: STARTUP_TIMEOUT_MS,
        attemptMsg: "Starting with CPU backend",
      },
    ];

    const skipRememberedVulkan = Boolean(binaryPaths.cpu) && this.gpuFallbackFailed;

    const ladder = rungs.filter(
      (rung) =>
        rung.binary &&
        !(rung.noDraft && !hasDraft) &&
        !(skipRememberedVulkan && rung.backend === "vulkan")
    );
    if (ladder.length === 0) throw new Error("No CPU llama-server binary available");

    let lastError = null;
    let vulkanFailed = false;
    let vulkanFailureReason = null;
    for (let i = 0; i < ladder.length; i++) {
      const rung = ladder[i];
      try {
        debugLogger.debug(rung.attemptMsg);
        await this._startWithBinary(
          rung.binary,
          // A fallback picks a new port after the ladder was built.
          withOption(rung.args, "--port", this.port),
          this._buildEnv(rung.binary),
          rung.timeout,
          options.startupSignal
        );
        this.activeBackend = rung.backend;
        if (rung.backend === "vulkan") {
          this.clearGpuFailure();
        } else if (rung.backend === "cpu" && vulkanFailed) {
          this._recordGpuFallback(vulkanFailureReason);
        }
        this.activeDraftModelPath = rung.mtp ? this.draftModelPath : null;
        this.activeSpeculativePromptLookup = Boolean(
          (rung.mtp || rung.promptLookupOnly) && this.speculativePromptLookup
        );
        // Without this the preflight would believe the full context is
        // available and send a prompt the server cannot take.
        this.activeContextSize = rung.contextSize ?? requestedContext;
        this.contextSize = this.activeContextSize;
        return;
      } catch (err) {
        options.startupSignal?.throwIfAborted();
        if (this.stopGeneration !== generation) throw cancelledError();
        if (err?.code === "LOCAL_MODEL_CANCELLED") throw err;
        // No other backend frees a port another process listens on; the next
        // request's scan starts past it (see findAvailablePort).
        if (err?.portTaken) throw err;
        lastError = err;
        if (rung.backend === "vulkan") {
          vulkanFailed = true;
          const reason =
            err?.gpuFailureReason ||
            (typeof err?.exitCode === "number" ? describeExitCode(err.exitCode) : null);
          if (reason) vulkanFailureReason = reason;
        }
        // A binary the OS refuses to launch (e.g. Smart App Control blocking
        // an unsigned Vulkan pack or its DLLs) fails the same way for every
        // arg variant; skip sibling rungs sharing it instead of re-triggering
        // OS prompts.
        if (err?.isLaunchError) {
          while (i + 1 < ladder.length && ladder[i + 1].binary === rung.binary) {
            i++;
          }
        }
        const next = ladder[i + 1];
        if (next) {
          debugLogger.warn(`${rung.name} backend failed, falling back to ${next.name}`, {
            error: err.message,
          });
          const port = await this.findAvailablePort();
          if (this.stopGeneration !== generation) throw cancelledError();
          this.port = port;
        }
      }
    }

    if (vulkanFailed) {
      this._recordGpuFallback(vulkanFailureReason);
    }
    throw lastError || new Error("No CPU llama-server binary available");
  }

  _buildEnv(binaryPath) {
    const binDir = path.dirname(binaryPath);
    const env = { ...process.env };

    if (process.platform === "darwin") {
      env.DYLD_LIBRARY_PATH = binDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : "");
    } else if (process.platform === "linux") {
      env.LD_LIBRARY_PATH = binDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : "");
    } else if (process.platform === "win32") {
      env.PATH = binDir + (env.PATH ? `;${env.PATH}` : "");
    }

    // Select GPU by UUID + PCI_BUS_ID order so the device is unambiguous. See #531.
    env.CUDA_DEVICE_ORDER = "PCI_BUS_ID";
    if (process.env.INTELLIGENCE_GPU_UUID) {
      env.CUDA_VISIBLE_DEVICES = process.env.INTELLIGENCE_GPU_UUID;
    }

    // Disable llama.cpp auto-fit memory probing (adds ~70s to startup). Set via env
    // so builds without --fit ignore it instead of erroring. See LLAMA_ARG_FIT.
    env.LLAMA_ARG_FIT = process.env.LLAMA_ARG_FIT || "off";

    return env;
  }

  _startWithBinary(binaryPath, args, env, timeoutMs, startupSignal) {
    let child;
    return new Promise((resolve, reject) => {
      debugLogger.debug("Spawning llama-server", { binary: binaryPath, port: this.port, args });

      startupSignal?.throwIfAborted();
      assertLocalModelOperation(this);
      try {
        child = spawn(binaryPath, args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          // ggml also loads backend libraries from the working directory, so it is the
          // binary's own directory (as for whisper-server), never a shared temp dir.
          cwd: path.dirname(binaryPath),
          env,
          detached: process.platform !== "win32",
        });
      } catch (error) {
        error.isLaunchError = true;
        error.gpuFailureReason = describeLaunchError(error);
        throw error;
      }
      lowerWindowsInferencePriority(child.pid);
      this.process = child;
      sidecarPidFile.write("llama", child.pid);

      let stderrBuffer = "";
      let exitCode = null;
      let exitSignal = null;
      let settled = false;

      const settle = (fn) => {
        if (settled) return;
        settled = true;
        startupSignal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => settle(() => reject(startupSignal.reason));
      startupSignal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (data) => {
        debugLogger.debug("llama-server stdout", { data: data.toString().trim() });
      });

      child.stderr.on("data", (data) => {
        stderrBuffer += data.toString();
        debugLogger.debug("llama-server stderr", { data: data.toString().trim() });
      });

      child.on("error", (error) => {
        debugLogger.error("llama-server process error", { error: error.message });
        if (this.process === child) this.ready = false;
        const launchError = new Error(`Failed to spawn llama-server: ${error.message}`);
        launchError.isLaunchError = true;
        launchError.gpuFailureReason = describeLaunchError(error);
        settle(() => reject(launchError));
      });

      child.on("close", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        debugLogger.debug("llama-server process exited", { code, signal });
        // A SIGKILLed server can exit after stop() moved on and the next one
        // spawned; losing that one's handle would orphan it.
        if (this.process && this.process !== child) return;
        this._cancelReservedInferences();
        this._resetHttpState();
        this.ready = false;
        this.process = null;
        this.stopHealthCheck();
        sidecarPidFile.clear("llama");
      });

      const port = this.port;
      const isLive = () => this.process === child && isLiveChild(child);

      const startTime = Date.now();
      let pollCount = 0;
      let consecutiveUnknowns = 0;

      const poll = async () => {
        if (settled) return;

        pollCount++;
        // Only a healthy listener owned by this child can make it ready.
        let owner = "none";
        if (isLive() && (await this.checkHealth())) {
          if (settled) return;
          owner = await this.checkPortOwner(child);
        }
        if (settled) return;
        // A late OS result must not undo a close or stop during either probe.
        if (this.stopPromise || this.port !== port || (this.process && this.process !== child)) {
          settle(() => reject(cancelledError()));
          return;
        }
        if (!isLive()) {
          // Node marks the child exited at "exit"; its last stderr and exit
          // status arrive only at "close", once stdio drains.
          if (child && this.process === child) await waitForChildClose(child, CHILD_CLOSE_WAIT_MS);
          if (settled) return;
          if (this.stopPromise || this.port !== port || (this.process && this.process !== child)) {
            settle(() => reject(cancelledError()));
            return;
          }
          const code = exitCode ?? child.exitCode;
          const signal = exitSignal ?? child.signalCode;
          const diagParts = [];
          if (signal) diagParts.push(`signal: ${signal}`);
          else if (code != null) diagParts.push(`exit code: ${formatExitCode(code)}`);
          const oomHint =
            signal === "SIGKILL"
              ? " — the process was killed by the OS, likely due to insufficient memory. Try a smaller/more quantized model, or reduce the context size."
              : "";
          const stderr = stderrBuffer.trim().slice(-800);
          const diagStr = diagParts.length ? ` (${diagParts.join(", ")})` : "";
          const startupError = new Error(
            `llama-server process died during startup${diagStr}${oomHint}${stderr ? `\nProcess output: ${stderr}` : ""}`
          );
          startupError.exitCode = code;
          startupError.signal = signal;
          startupError.gpuFailureReason = extractWhisperGpuFailureReason({
            stderr: stderrBuffer,
            exitCode: code,
            signal,
          });
          if (process.platform === "win32" && isWindowsCodeIntegrityExitCode(code)) {
            startupError.isLaunchError = true;
          }
          settle(() => reject(startupError));
          return;
        }

        // Our live child answers, but another process listens on the port too
        // (or holds it before our bind): no amount of waiting changes that.
        if (owner === "other") {
          this.takenPort = port;
          settle(() => reject(portTakenError(port)));
          return;
        }
        // "unknown" retries briefly so a slow or briefly failing netstat/lsof
        // call can succeed, then falls back to the health answer instead of
        // stalling until the full startup deadline.
        consecutiveUnknowns = owner === "unknown" ? consecutiveUnknowns + 1 : 0;
        const unchecked =
          owner === "unavailable" ||
          (owner === "unknown" &&
            (consecutiveUnknowns >= MAX_UNKNOWN_OWNER_CHECKS ||
              Date.now() - startTime >= timeoutMs));
        if (unchecked) warnPortOwnerUnchecked(debugLogger, "llama-server", port, owner);
        if (owner === "child" || unchecked) {
          this.ready = true;
          debugLogger.debug("llama-server ready", {
            startupTimeMs: Date.now() - startTime,
            pollCount,
          });
          settle(() => resolve());
          return;
        }

        if (Date.now() - startTime >= timeoutMs) {
          const timeoutError = new Error(`llama-server failed to start within ${timeoutMs}ms`);
          timeoutError.gpuFailureReason = extractWhisperGpuFailureReason({
            stderr: stderrBuffer,
            timeoutMs,
          });
          settle(() => reject(timeoutError));
          return;
        }

        setTimeout(poll, STARTUP_POLL_INTERVAL_MS);
      };

      // Let an asynchronous spawn error classify the launch failure before the first probe.
      setImmediate(poll);
    }).catch(async (error) => {
      // No idle timer is armed until startup succeeds. Reap every failed
      // attempt, including the last backend, unless stop already owns it.
      if (child && this.process === child && !this.stopPromise && !startupSignal?.aborted) {
        if (isLiveChild(child)) {
          await this._killCurrentProcess();
        } else {
          // Child already exited, but stdio "close" did not arrive before CHILD_CLOSE_WAIT_MS
          this.ready = false;
          this.process = null;
          this.stopHealthCheck();
          sidecarPidFile.clear("llama");
        }
      }
      throw error;
    });
  }

  _resetHttpState() {
    this.cancelPrewarmPrompt();
    this.httpAgent?.destroy();
    this.httpAgent = null;
    this.warmedPromptKey = null;
  }

  async _killCurrentProcess() {
    this._resetHttpState();
    if (!this.process) return;

    this.stopHealthCheck();

    try {
      killProcess(this.process, "SIGTERM");
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          if (this.process) killProcess(this.process, "SIGKILL");
          resolve();
        }, 5000);

        if (this.process) {
          this.process.once("close", () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });
    } catch (error) {
      debugLogger.error("Error killing llama-server process", { error: error.message });
    }

    this.process = null;
    this.ready = false;
  }

  // Who listens on the server's port (see getPortListenerOwnership)
  checkPortOwner(child) {
    if (!child || this.process !== child) return Promise.resolve("none");
    return getPortListenerOwnership(this.port, child.pid);
  }

  checkHealth() {
    return new Promise((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: "/health",
          method: "GET",
          timeout: HEALTH_CHECK_TIMEOUT_MS,
          // Never pooled: a kept-alive connection to whoever answered before the
          // server bound its port could otherwise carry a later request
          agent: false,
        },
        (res) => {
          resolve(res.statusCode === 200);
          res.resume();
        }
      );

      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  startHealthCheck() {
    this.stopHealthCheck();
    this.healthCheckFailures = 0;
    this.healthCheckInterval = setInterval(async () => {
      try {
        if (!this.process) {
          this.stopHealthCheck();
          return;
        }
        if (await this.checkHealth()) {
          this.healthCheckFailures = 0;
        } else {
          this.healthCheckFailures++;
          if (this.healthCheckFailures >= HEALTH_CHECK_FAILURE_THRESHOLD) {
            debugLogger.warn("llama-server health check failed", {
              consecutiveFailures: this.healthCheckFailures,
            });
            this.ready = false;
          }
        }
      } catch (err) {
        debugLogger.error("Health check error", { error: err.message });
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  stopHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  // The "Keep model loaded" setting. Every window resends it on load and when
  // its local-model or policy inputs change, so only a change may touch the timer.
  setKeepResident(keepResident) {
    if (this.keepResident === keepResident) return;
    this.keepResident = keepResident;
    if (keepResident) this.clearIdleTimer();
    // A start in progress arms the timer itself once the server is ready.
    else if (this.process && !this.startupPromise) this.resetIdleTimer();
  }

  holdForDictation(modelPath, signal) {
    if (signal.aborted || this.modelPath !== modelPath) return;
    this.cancelPrewarmPrompt();
    this.dictationModelPath = modelPath;
    this.clearIdleTimer();
    signal.addEventListener(
      "abort",
      () => {
        this.dictationModelPath = null;
        if (this.ready && this.modelPath === modelPath) this.resetIdleTimer();
      },
      { once: true }
    );
  }

  resetIdleTimer() {
    this.clearIdleTimer();
    // Explicit stop, model/context changes and app shutdown still release it.
    if (
      this.keepResident ||
      (this.dictationModelPath && this.dictationModelPath === this.modelPath)
    )
      return;
    const timer = setTimeout(async () => {
      // Streaming chat talks to the port directly, so only the server knows
      // whether an answer that outlived the timeout is still being generated.
      const busy = await this._slotsBusy();
      if (this.idleTimer !== timer) return;
      if (busy || this.inferenceReservations.size) {
        this.resetIdleTimer();
        return;
      }
      debugLogger.info("llama-server idle timeout reached, stopping to free VRAM", {
        timeoutMs: IDLE_TIMEOUT_MS,
        model: this.modelPath ? path.basename(this.modelPath) : null,
      });
      this.stop();
    }, IDLE_TIMEOUT_MS);
    // Freeing an idle server is housekeeping; it must never hold the process open.
    timer.unref();
    this.idleTimer = timer;
  }

  async _slotsBusy() {
    const slots = await this._requestJson("/slots");
    return Array.isArray(slots) && slots.some((slot) => slot.is_processing);
  }

  /** Waits for active answers; settings-driven stops can be cancelled by reuse. */
  async stopWhenIdle({ cancelOnReuse = true } = {}) {
    const request = {};
    if (cancelOnReuse) this.deferredStop = request;
    await this.startupPromise?.catch(() => {});
    const server = this.process;
    const isCurrent = () =>
      this.process === server && (!cancelOnReuse || this.deferredStop === request);
    while (server && isCurrent()) {
      if (!(await this._slotsBusy()) && !this.inferenceReservations.size) break;
      if (!isCurrent()) break;
      await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_INTERVAL_MS).unref?.());
    }
    if (!isCurrent()) return false;
    if (cancelOnReuse) this.deferredStop = null;
    await this.stop();
    return true;
  }

  cancelDeferredStop() {
    this.deferredStop = null;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Small JSON round-trip against the running server.
   *
   * Resolves null on any failure rather than rejecting: these calls exist to
   * make a decision more precise, so a broken one must degrade to the estimate
   * and never fail the user's request.
   */
  _requestJson(
    path,
    body = null,
    timeoutMs = PREFLIGHT_TIMEOUT_MS,
    onTimeout = null,
    { signal, onRequest } = {}
  ) {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let onAbort;
      const payload = body === null ? null : JSON.stringify(body);
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path,
          method: payload === null ? "GET" : "POST",
          headers: payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {},
          agent: this.httpAgent || undefined,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("end", () => {
            if (settled) return;
            if (res.statusCode !== 200) return finish(null);
            try {
              finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              finish(null);
            }
          });
          res.on("error", () => finish(null));
          res.on("close", () => {
            if (!res.complete) finish(null);
          });
        }
      );

      const finish = (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        onRequest?.(null, req);
        resolve(value);
      };

      onAbort = () => {
        finish(null);
        req.destroy();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", () => finish(null));
      req.on("timeout", () => {
        finish(onTimeout);
        req.destroy();
      });
      onRequest?.(req, req);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * The context window actually in force, which the GPU startup ladder may
   * reduce below the requested size. Returns null when it cannot be read.
   */
  async usableContextSize() {
    if (!this.ready || !this.process) return null;
    const props = await this._requestJson("/props");
    const contextSize = props?.default_generation_settings?.n_ctx;
    return Number.isFinite(contextSize) && contextSize > 0 ? contextSize : null;
  }

  /**
   * Exact token count for the prompt as the server will actually see it, chat
   * template included. Roughly 15 ms for an 85 KB prompt, which is cheap
   * enough to make the difference between a right-sized window and a 400.
   */
  async countPromptTokens(messages, options = {}) {
    if (!this.ready || !this.process) return null;

    const payload = { messages };
    // Must mirror inference() exactly, or we would price a different prompt
    // than the one we go on to send.
    if (options.disableThinking !== false) {
      payload.chat_template_kwargs = { enable_thinking: false };
    }

    assertLocalModelOperation(this);
    const templated = await this._requestJson(
      "/apply-template",
      payload,
      PREFLIGHT_TIMEOUT_MS,
      null,
      { signal: options.signal }
    );
    if (typeof templated?.prompt !== "string") return null;

    assertLocalModelOperation(this);
    options.signal?.throwIfAborted();
    const tokenized = await this._requestJson(
      "/tokenize",
      { content: templated.prompt },
      PREFLIGHT_TIMEOUT_MS,
      null,
      { signal: options.signal }
    );
    return Array.isArray(tokenized?.tokens) ? tokenized.tokens.length : null;
  }

  async inference(messages, options = {}) {
    // Nothing to authorize once stopped, which clears the model: that's the
    // ordinary not-running error, not a refusal of a model nobody named.
    if (!this.ready || !this.process) return this._policyAllowedInference(messages, options);
    return runLocalModelOperation(
      this,
      "llm",
      this.localModelIdForPath?.(this.modelPath),
      () => this._policyAllowedInference(messages, options),
      { onAbort: () => this.cancelInference() }
    );
  }

  async _policyAllowedInference(messages, options = {}) {
    if (!this.ready || !this.process) {
      throw new Error("llama-server is not running");
    }
    // cancelInference() only reaches a request already sent; one cancelled on
    // the way here is never sent.
    if (options.signal?.aborted) throw cancelledError();

    this.cancelPrewarmPrompt();
    this.clearIdleTimer();

    const requestBody = {
      messages,
      temperature: options.temperature ?? 0.7,
      max_tokens: options.max_tokens ?? 512,
      stream: false,
      cache_prompt: options.cachePrompt ?? true,
    };
    if (options.responseFormat) requestBody.response_format = options.responseFormat;

    // Without this, Qwen chat templates think into `reasoning_content` first
    // and can spend the whole budget there. Non-Qwen templates ignore it.
    const suppressThinking = options.disableThinking !== false;
    if (suppressThinking) {
      requestBody.chat_template_kwargs = { enable_thinking: false };
    }

    const body = JSON.stringify(requestBody);
    const systemContent = messages?.[0]?.role === "system" ? messages[0].content : "";
    const modelPathAtSend = this.modelPath;

    let req;
    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(value);
      };

      req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
          agent: this.httpAgent || undefined,
          timeout: 300000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("end", () => {
            if (settled) return;
            const data = Buffer.concat(chunks).toString("utf8");
            debugLogger.debug("llama-server inference completed", {
              statusCode: res.statusCode,
              elapsed: Date.now() - startTime,
            });

            if (res.statusCode !== 200) {
              finish(buildResponseError(res.statusCode, data));
              return;
            }

            if (modelPathAtSend && this.modelPath === modelPathAtSend) {
              this.warmedPromptKey = systemContent ? `${modelPathAtSend}\0${systemContent}` : null;
            }

            try {
              const response = JSON.parse(data);
              const choice = response.choices?.[0];
              const message = choice?.message;
              const truncated = ["length", "max_tokens"].includes(choice?.finish_reason);
              // A cut-off reply with no content spent its whole budget reasoning
              // (#2187): there is no answer to return, whichever field the
              // reasoning sits in. Lenient callers still accept a partial answer.
              if (truncated && (options.requireCompleteOutput || !message?.content?.trim())) {
                // The renderer maps the code to the cleanup toast's wording (#2091).
                const error = new Error("Model output was truncated");
                error.code = "OUTPUT_TRUNCATED";
                finish(error);
                return;
              }
              if (truncated) {
                debugLogger.warn("llama-server reply was cut off at max_tokens", {
                  maxTokens: requestBody.max_tokens,
                });
              }
              if (options.responseFormat) {
                if (choice?.finish_reason !== "stop") {
                  finish(
                    Object.assign(new Error("Model completion could not be verified"), {
                      code: "OUTPUT_COMPLETION_UNVERIFIED",
                    })
                  );
                  return;
                }
                finish(null, typeof message?.content === "string" ? message.content : "");
                return;
              }
              // Some builds still route a suppressed-thinking answer into
              // `reasoning_content` (#809). With thinking on, that field is the
              // reasoning itself, which must never stand in for the answer.
              const text =
                message?.content || (suppressThinking && message?.reasoning_content) || "";
              finish(null, text.trim());
            } catch (e) {
              finish(new Error(`Failed to parse llama-server response: ${e.message}`));
            }
          });
          res.on("error", (error) => {
            finish(new Error(`llama-server request failed: ${error.message}`));
          });
          res.on("close", () => {
            if (!res.complete) {
              finish(new Error("llama-server request failed: response closed prematurely"));
            }
          });
        }
      );

      req.on("error", (error) => {
        finish(new Error(`llama-server request failed: ${error.message}`));
      });
      req.on("timeout", () => {
        finish(new Error("llama-server request timed out"));
        req.destroy();
      });

      this.activeRequest = req;
      req.write(body);
      req.end();
    }).finally(() => {
      if (this.activeRequest === req) this.activeRequest = null;
      this.resetIdleTimer();
    });
  }

  // Closing the connection is what makes llama-server stop generating.
  cancelInference() {
    this.activeRequest?.destroy(new Error("cancelled"));
  }

  cancelPrewarmPrompt() {
    if (this.prewarmRequest) {
      this.prewarmRequest.destroy();
      this.prewarmRequest = null;
    }
  }

  // The renderer supplies the same static prefix and tool schemas as a scoped
  // control turn. No result is dispatched and the model never receives a user task.
  async prewarmControl(prompt, signal) {
    if (!this.ready || !this.process || signal?.aborted) return false;
    return runLocalModelOperation(
      this,
      "llm",
      this.localModelIdForPath?.(this.modelPath),
      () => this._policyAllowedPrewarmControl(prompt, localModelOperationSignal(this, signal)),
      { memoryOnly: true }
    );
  }

  async _policyAllowedPrewarmControl(prompt, signal) {
    const { messages, tools, chat_template_kwargs, think } = prompt;
    if (
      !Array.isArray(messages) ||
      messages.length !== 2 ||
      messages[0]?.role !== "system" ||
      messages[1]?.role !== "user" ||
      typeof messages[0].content !== "string" ||
      messages[1].content !== "." ||
      !Array.isArray(tools) ||
      !tools.length
    )
      return false;
    const body = { messages, tools, chat_template_kwargs, think };
    const encoded = JSON.stringify(body);
    if (encoded.length > 16_384) return false;
    const server = this.process;
    const key = `control\0${this.modelPath}\0${encoded}`;
    if (this.warmedPromptKey === key) return true;
    // Streaming requests go straight to the port. A foreground handoff, a
    // dictation hold or a new process during the slot check wins the race.
    if (
      this.prewarmRequest ||
      (await this._isBusy(MIN_SLOTS_READ_MS)) ||
      signal?.aborted ||
      this.process !== server ||
      !this.ready ||
      this.prewarmRequest ||
      this.dictationModelPath ||
      this.inferenceReservations.size ||
      this.deferredStop
    )
      return false;
    return this._sendPrewarmPrompt(body, key, signal, CONTROL_PREFILL_TIMEOUT_MS);
  }

  // Evaluate the cleanup system prompt + opening <transcript> tag into llama-server's
  // KV cache while the user is still speaking, so post-STT cleanup skips prefix prefill.
  async prewarmPrompt(systemPrompt, signal) {
    if (!this.ready || !this.process || !systemPrompt || signal?.aborted) return false;
    return runLocalModelOperation(
      this,
      "llm",
      this.localModelIdForPath?.(this.modelPath),
      () => this._policyAllowedPrewarmPrompt(systemPrompt, localModelOperationSignal(this, signal)),
      { memoryOnly: true, onAbort: () => this.cancelPrewarmPrompt() }
    );
  }

  async _policyAllowedPrewarmPrompt(systemPrompt, signal) {
    if (
      !systemPrompt ||
      !this.ready ||
      !this.process ||
      !this.modelPath ||
      signal?.aborted ||
      this.activeRequest ||
      this.inferenceReservations.size > 0 ||
      (this.contextSize && systemPrompt.length > this.contextSize * 3)
    ) {
      return false;
    }

    const promptKey = `${this.modelPath}\0${systemPrompt}`;
    if (this.warmedPromptKey === promptKey) return true;

    this.cancelPrewarmPrompt();

    return this._sendPrewarmPrompt(
      {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: "<transcript>\n" },
        ],
        chat_template_kwargs: { enable_thinking: false },
      },
      promptKey,
      signal,
      PREFLIGHT_TIMEOUT_MS
    );
  }

  async _sendPrewarmPrompt(body, promptKey, signal, timeout) {
    const server = this.process;
    this.warmedPromptKey = null;
    const response = await this._requestJson(
      "/v1/chat/completions",
      {
        ...body,
        temperature: 0,
        max_tokens: 1,
        stream: false,
        cache_prompt: true,
      },
      timeout,
      null,
      {
        signal,
        onRequest: (next, current) => {
          if (next) this.prewarmRequest = next;
          else if (this.prewarmRequest === current) this.prewarmRequest = null;
        },
      }
    );

    if (!response || signal?.aborted || !this.ready || server !== this.process) return false;
    this.warmedPromptKey = promptKey;
    return true;
  }

  async stop() {
    this.stopGeneration++;
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this._stop();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  async _stop() {
    this.ready = false;
    this._cancelReservedInferences();
    this._resetHttpState();
    this.cancelDeferredStop();
    this.clearIdleTimer();
    this.stopHealthCheck();

    if (!this.process) {
      this.ready = false;
      this.contextSize = null;
      return;
    }

    debugLogger.debug("Stopping llama-server");

    try {
      killProcess(this.process, "SIGTERM");

      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          if (this.process) {
            killProcess(this.process, "SIGKILL");
          }
          resolve();
        }, 5000);

        if (this.process) {
          this.process.once("close", () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });
    } catch (error) {
      debugLogger.error("Error stopping llama-server", { error: error.message });
    }

    this._resetHttpState();
    this.process = null;
    this.ready = false;
    this.port = null;
    this.modelPath = null;
    this.draftModelPath = null;
    this.draftSpecType = null;
    this.activeDraftModelPath = null;
    this.speculativePromptLookup = false;
    this.activeSpeculativePromptLookup = false;
    this.activeBackend = null;
    this.contextSize = null;
    this.activeContextSize = null;
  }

  getStatus() {
    const running = this.ready && isLiveChild(this.process);
    const backend = running ? this.activeBackend : null;
    return {
      available: this.isAvailable(),
      running,
      port: this.port,
      modelPath: this.modelPath,
      modelName: this.modelPath ? path.basename(this.modelPath, ".gguf") : null,
      backend,
      gpuAccelerated: backend === "vulkan" || backend === "metal",
      gpuFailed: this.gpuFallbackFailed,
      gpuFailReason: this.gpuFallbackReason,
    };
  }

  _recordGpuFallback(reason) {
    this.gpuFallbackFailed = true;
    this.gpuFallbackReason = reason || null;
    this.onGpuFallback?.({ reason: this.gpuFallbackReason });
  }

  clearGpuFailure() {
    this.gpuFallbackFailed = false;
    this.gpuFallbackReason = null;
  }

  resetGpuDetection() {
    this.activeBackend = null;
    this.cachedServerBinaryPaths = null;
    this.clearGpuFailure();
  }
}

module.exports = LlamaServerManager;
module.exports.resolveLlamaThreads = resolveLlamaThreads;
