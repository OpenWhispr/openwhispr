const { spawn } = require("child_process");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { killProcess } = require("../utils/process");
const {
  findAvailablePort,
  getAvailableParallelism,
  isExecutableFile,
  resolveBinaryPath,
} = require("../utils/serverUtils");
const {
  MAX_UNKNOWN_OWNER_CHECKS,
  getPortListenerOwnership,
  isLiveChild,
  waitForChildClose,
  warnPortOwnerUnchecked,
} = require("../utils/portListenerOwner");
const { getSafeTempDir } = require("./safeTempDir");
const { convertToWav, isPcm16Mono16kWav } = require("./ffmpegUtils");
const { createAbortError } = require("./abortError");
const sidecarPidFile = require("./sidecarPidFile");
const { sanitizeWhisperVadConfig, DEFAULT_WHISPER_VAD_CONFIG } = require("./whisperVadConfig");
const {
  computeTranscriptionTimeoutMs,
  PCM16_MONO_16K_BYTES_PER_SECOND,
} = require("./transcriptionTimeout");

const PORT_RANGE_START = 8178;
const PORT_RANGE_END = 8199;
const STARTUP_TIMEOUT_MS = 30000;
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
// With "unload when idle" on, a local server with no request for this long is
// stopped so its model leaves memory.
const IDLE_UNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
// How long a startup failure waits for an exited child's stdio to drain
const CHILD_CLOSE_WAIT_MS = 1000;
const DEFAULT_WHISPER_THREADS = 4;
const MAX_AUTO_WHISPER_THREADS = 12;
const MAX_MANUAL_WHISPER_THREADS = 64;
const AUTO_THREAD_RATIO = 0.75;
// Decoder anti-hallucination thresholds sent with /inference requests. whisper.cpp's
// defaults (entropy 2.4, logprob -1.0) let a mostly-silent 30s decode window pass the
// repetition check and emit training-data outro boilerplate ("Thank you for watching",
// "Продолжение следует..."). These values cut the hallucinated-tail rate from 2.25% to
// 0.06% over 4,814 real dictations. See #1458. The raised entropy also sends more
// windows into whisper.cpp's temperature-fallback loop (re-decoding a window up to
// ~6x), which a continuous load cannot afford: meeting chunks pass
// skipDecoderThresholds to keep the server defaults — they already have RMS-gate,
// VAD, and holdback/dedup hallucination protection.
const INFERENCE_DECODER_FIELDS = Object.freeze({
  entropy_thold: "2.8",
  logprob_thold: "-1.25",
});
const WAV_HEADER_BYTES = 44;
// Multi-window recordings over 2 minutes pass max_context=0 per /inference request so
// whisper.cpp's carried text context cannot lock into a multi-minute repetition loop (#2336),
// while short dictations keep full initial_prompt dictionary and zh-CN/zh-TW script biasing.
const LONG_AUDIO_CONTEXT_CUTOFF_SECONDS = 120;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function parsePositiveInteger(value) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return parsed > 0 ? parsed : null;
}

function createThreadResolution(threads, source, availableParallelism) {
  return { threads, source, availableParallelism };
}

function resolveWhisperThreads(options = {}, runtime = {}) {
  const availableParallelism =
    parsePositiveInteger(runtime.availableParallelism) || getAvailableParallelism();

  const explicitThreads = parsePositiveInteger(options.threads);
  if (explicitThreads) {
    return createThreadResolution(
      clamp(explicitThreads, 1, MAX_MANUAL_WHISPER_THREADS),
      "options",
      availableParallelism
    );
  }

  const env = runtime.env || process.env;
  const envThreads = env.WHISPER_THREADS;
  const shouldAutoTune = !envThreads || String(envThreads).trim().toLowerCase() === "auto";

  if (!shouldAutoTune) {
    const parsedEnvThreads = parsePositiveInteger(envThreads);
    if (parsedEnvThreads) {
      return createThreadResolution(
        clamp(parsedEnvThreads, 1, MAX_MANUAL_WHISPER_THREADS),
        "env",
        availableParallelism
      );
    }
  }

  const autoThreads = clamp(
    Math.floor(availableParallelism * AUTO_THREAD_RATIO),
    DEFAULT_WHISPER_THREADS,
    MAX_AUTO_WHISPER_THREADS
  );

  if (autoThreads <= DEFAULT_WHISPER_THREADS) {
    return createThreadResolution(
      null,
      shouldAutoTune ? "default" : "invalid-env",
      availableParallelism
    );
  }

  return createThreadResolution(
    autoThreads,
    shouldAutoTune ? "auto" : "invalid-env-auto",
    availableParallelism
  );
}

function shouldFallbackToDefaultThreads(resolution) {
  return (
    resolution.threads && (resolution.source === "auto" || resolution.source === "invalid-env-auto")
  );
}

function getThreadSignature(resolution) {
  return `threads:${resolution.threads || "default"}`;
}

function isVadActive(options = {}) {
  return options.vadEnabled === true && !!options.vadModelPath;
}

function getVadSignature(options = {}) {
  if (!isVadActive(options)) return "vad:off";
  const vadConfig = sanitizeWhisperVadConfig(options.vadConfig || DEFAULT_WHISPER_VAD_CONFIG);
  return `vad:on:${options.vadModelPath}:${JSON.stringify(vadConfig)}`;
}

function buildWhisperSpawnEnv({ serverBinaryDir, ffmpegDir = null, baseEnv = process.env }) {
  const env = { ...baseEnv };
  env.PATH = (ffmpegDir ? ffmpegDir + ":" : "") + serverBinaryDir + ":" + (baseEnv.PATH || "");
  return env;
}

function buildWhisperServerArgs({
  modelPath,
  port,
  language,
  threads,
  vadEnabled = false,
  vadModelPath = null,
  vadConfig,
}) {
  const args = ["--model", modelPath, "--host", "127.0.0.1", "--port", String(port)];

  if (threads) args.push("--threads", String(threads));

  // whisper.cpp defaults to English when --language is omitted;
  // explicitly pass "auto" to enable language auto-detection
  args.push("--language", language || "auto");

  // whisper.cpp v1.9.x turned token timestamps on for every request and forces max_len=60
  // when it is unset, so the server wraps segments at 60 characters. split_on_word is off,
  // so the wrap lands on a token boundary and breaks words mid-word ("abschalten" -> "abs" +
  // "chalten"); we join segments into one string, so the break surfaces as a stray space.
  // See #1348.
  //
  // Raise max_len to switch the wrap off rather than passing --no-timestamps, which took the
  // decoder's timestamp tokens with it: without them whisper.cpp advances `seek` a full 30s
  // window no matter where the decode actually stopped, silently discarding the audio in
  // between. See #2150. A segment covers at most one 30s window; the longest measured is
  // 186 characters.
  args.push("--max-len", "4096");

  if (isVadActive({ vadEnabled, vadModelPath })) {
    const cfg = sanitizeWhisperVadConfig(vadConfig || DEFAULT_WHISPER_VAD_CONFIG);
    args.push(
      "--vad",
      "--vad-model",
      vadModelPath,
      "--vad-threshold",
      String(cfg.threshold),
      "--vad-min-speech-duration-ms",
      String(cfg.minSpeechDurationMs),
      "--vad-min-silence-duration-ms",
      String(cfg.minSilenceDurationMs),
      "--vad-max-speech-duration-s",
      String(cfg.maxSpeechDurationS),
      "--vad-speech-pad-ms",
      String(cfg.speechPadMs),
      "--vad-samples-overlap",
      String(cfg.samplesOverlap)
    );
  }

  return args;
}

function shouldRetryAfterServerReplaced({
  isConnectionError,
  isRemote,
  stopRequested,
  ready,
  sameModel,
}) {
  // A concurrent caller already restarted the server; retry only if it is up
  // and still serving the same model (a model switch must not answer for it).
  return !!isConnectionError && !isRemote && !stopRequested && !!ready && !!sameModel;
}

function startupStoppedError() {
  return Object.assign(new Error("whisper-server startup interrupted by stop"), {
    isStopped: true,
  });
}

class WhisperServerManager extends EventEmitter {
  constructor() {
    super();
    this.process = null;
    this.hostname = "127.0.0.1";
    this.port = null;
    this.takenPort = null;
    this.ready = false;
    this.isRemote = false;
    this.modelPath = null;
    this.startupPromise = null;
    this.healthCheckInterval = null;
    this.cachedFFmpegPath = null;
    this.canConvert = false;
    this.startGeneration = 0;
    this.stopGeneration = 0;
    this._stopRequested = false;
    this.vadSignature = "vad:off";
    this.threadSignature = "threads:default";
    this.lastStartOptions = {};
    // Off by default: the model stays resident between dictations (#766).
    this.unloadWhenIdle = false;
    this.idleTimer = null;
    this._activeTranscriptions = 0;
    this._idleHolds = new Set();
    this.stopPromise = null;
    this._startingModelPath = null;
  }

  getFFmpegPath() {
    if (this.cachedFFmpegPath) return this.cachedFFmpegPath;

    try {
      let ffmpegPath = require("ffmpeg-static");
      ffmpegPath = path.normalize(ffmpegPath);

      // Try unpacked ASAR path first (production builds unpack ffmpeg-static)
      const unpackedPath = ffmpegPath.includes("app.asar")
        ? ffmpegPath.replace(/app\.asar([/\\])/, "app.asar.unpacked$1")
        : null;

      if (unpackedPath && fs.existsSync(unpackedPath)) {
        // Ensure executable permissions on non-Windows
        {
          try {
            fs.accessSync(unpackedPath, fs.constants.X_OK);
          } catch {
            try {
              fs.chmodSync(unpackedPath, 0o755);
            } catch (chmodErr) {
              debugLogger.warn("Failed to chmod FFmpeg", { error: chmodErr.message });
            }
          }
        }
        this.cachedFFmpegPath = unpackedPath;
        return unpackedPath;
      }

      // Try original path (development or if not in ASAR)
      if (fs.existsSync(ffmpegPath)) {
        {
          try {
            fs.accessSync(ffmpegPath, fs.constants.X_OK);
          } catch {
            // Not executable, fall through to system candidates
            debugLogger.debug("FFmpeg exists but not executable", { ffmpegPath });
            throw new Error("Not executable");
          }
        }
        this.cachedFFmpegPath = ffmpegPath;
        return ffmpegPath;
      }
    } catch (err) {
      debugLogger.debug("Bundled FFmpeg not available", { error: err.message });
    }

    // Try system FFmpeg locations
    const systemCandidates = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];

    for (const candidate of systemCandidates) {
      if (fs.existsSync(candidate)) {
        this.cachedFFmpegPath = candidate;
        return candidate;
      }
    }

    const pathEnv = process.env.PATH || "";
    const pathSep = ":";
    const pathDirs = pathEnv.split(pathSep).map((entry) => entry.replace(/^"|"$/g, ""));
    const pathBinary = "ffmpeg";

    for (const dir of pathDirs) {
      if (!dir) continue;
      const candidate = path.join(dir, pathBinary);
      if (!fs.existsSync(candidate)) continue;
      {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      this.cachedFFmpegPath = candidate;
      return candidate;
    }

    debugLogger.debug("FFmpeg not found");
    return null;
  }

  getServerBinaryPath() {
    const platform = process.platform;
    const arch = process.arch;
    const platformArch = `${platform}-${arch}`;
    const binaryName = `whisper-server-${platformArch}`;
    const genericName = "whisper-server";

    return resolveBinaryPath(binaryName, genericName);
  }

  isAvailable() {
    return this.getServerBinaryPath() !== null;
  }

  async connectRemote(url) {
    const parsed = new URL(url);
    const hostname = parsed.hostname;
    const port = parseInt(parsed.port, 10) || (parsed.protocol === "https:" ? 443 : 80);

    debugLogger.debug("Connecting to remote whisper-server", { hostname, port });

    const reachable = await new Promise((resolve) => {
      const req = http.request(
        { hostname, port, path: "/", method: "GET", timeout: HEALTH_CHECK_TIMEOUT_MS },
        (res) => {
          resolve(true);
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

    if (!reachable) {
      throw new Error(`Remote whisper-server unreachable at ${hostname}:${port}`);
    }

    this.clearIdleTimer();
    if (this.stopPromise) {
      await this.stopPromise;
    }
    if (this.process) {
      await this.stop();
    }

    this.hostname = hostname;
    this.port = port;
    this.ready = true;
    this.isRemote = true;
    this.canConvert = !!this.getFFmpegPath();
    this.clearIdleTimer();

    this.startHealthCheck();

    debugLogger.info("Connected to remote whisper-server", { hostname, port });
  }

  async findAvailablePort() {
    return findAvailablePort(PORT_RANGE_START, PORT_RANGE_END, { startAfter: this.takenPort });
  }

  async start(modelPath, options = {}) {
    const stopGen = this.stopGeneration;
    const threadResolution = resolveWhisperThreads(options);
    const nextThreadSignature = getThreadSignature(threadResolution);
    const nextVadSignature = getVadSignature(options);

    for (;;) {
      if (this.stopPromise) {
        await this.stopPromise;
        if (this.stopGeneration !== stopGen) throw startupStoppedError();
        continue;
      }
      if (this.startupPromise) {
        // Share an in-flight load for the same model so overlapping callers with
        // differing VAD/options do not restart the server before the first caller
        // uses it. Different-model callers wait and abort if stop() lands meanwhile.
        if (!this._startingModelPath || this._startingModelPath === modelPath) {
          return this.startupPromise;
        }
        await this.startupPromise.catch(() => {});
        // Let the caller that loaded this model send its request first
        await new Promise((resolve) => setImmediate(resolve));
        if (this.stopGeneration !== stopGen) throw startupStoppedError();
        continue;
      }
      // Never replace a model while it is serving a request.
      if (!this.isRemote && this._activeTranscriptions > 0 && this.modelPath !== modelPath) {
        await new Promise((resolve) => this.once("transcriptions-settled", resolve));
        if (this.stopGeneration !== stopGen) throw startupStoppedError();
        continue;
      }
      break;
    }

    // Remember the options so a wake re-warm can reload with the same VAD/thread
    // signature and survive start()'s no-op guard on the next dictation. See #766.
    this.lastStartOptions = { ...options };
    delete this.lastStartOptions.stopGen;

    if (
      this.ready &&
      this.modelPath === modelPath &&
      !this.isRemote &&
      this.vadSignature === nextVadSignature &&
      this.threadSignature === nextThreadSignature
    ) {
      this.resetIdleTimer();
      return;
    }

    this._startingModelPath = modelPath;
    // Assigned before any await so concurrent callers cannot both spawn a server.
    this.startupPromise = (async () => {
      if (this.process || this.isRemote) {
        await this._stopForRestart(stopGen);
      }
      this._stopRequested = false;
      this.isRemote = false;
      this.hostname = "127.0.0.1";
      this.vadSignature = nextVadSignature;
      this.threadSignature = nextThreadSignature;
      await this._doStart(modelPath, { ...options, threadResolution, stopGen });
    })();
    try {
      await this.startupPromise;
    } finally {
      this.startupPromise = null;
      this._startingModelPath = null;
    }
    this.resetIdleTimer();
  }

  async _stopForRestart(stopGen) {
    await this.stop({ internal: true });
    if (this.stopGeneration !== stopGen) throw startupStoppedError();
  }

  // The "Unload transcription model when idle" setting. Every window resends it,
  // so only a change may touch the timer.
  setUnloadWhenIdle(enabled) {
    if (this.unloadWhenIdle === enabled) return;
    this.unloadWhenIdle = enabled;
    if (!enabled) this.clearIdleTimer();
    else this.resetIdleTimer();
  }

  setIdleHold(key, active) {
    if (!key) return;
    if (active) {
      this._idleHolds.add(key);
      this.clearIdleTimer();
      return;
    }
    if (this._idleHolds.delete(key) && this._idleHolds.size === 0) {
      this.resetIdleTimer();
    }
  }

  hasIdleHolds() {
    return this._idleHolds.size > 0;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _canIdleStop() {
    return (
      this.unloadWhenIdle &&
      !this.isRemote &&
      Boolean(this.process) &&
      !this.stopPromise &&
      !this.startupPromise &&
      this._activeTranscriptions === 0 &&
      this._idleHolds.size === 0
    );
  }

  resetIdleTimer() {
    this.clearIdleTimer();
    if (!this._canIdleStop()) return;
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer) return;
      this.idleTimer = null;
      if (!this._canIdleStop()) return;
      debugLogger.info("whisper-server idle timeout reached, stopping to free memory", {
        timeoutMs: IDLE_UNLOAD_TIMEOUT_MS,
        model: this.modelPath ? path.basename(this.modelPath) : null,
      });
      this.emit("idle-stop");
      this.stop().catch((error) => {
        debugLogger.warn("Failed to stop idle whisper-server", { error: error.message });
      });
    }, IDLE_UNLOAD_TIMEOUT_MS);
    // Freeing an idle server is housekeeping; it must never hold the process open.
    timer.unref?.();
    this.idleTimer = timer;
  }

  async _doStart(modelPath, options = {}) {
    const stopGen = options.stopGen ?? this.stopGeneration;
    this.startGeneration += 1;
    this._stopRequested = false;
    const threadResolution = options.threadResolution || resolveWhisperThreads(options);
    const serverBinary = this.getServerBinaryPath();
    if (!serverBinary) throw new Error("whisper-server binary not found");
    if (!fs.existsSync(modelPath)) throw new Error(`Model file not found: ${modelPath}`);

    const port = await this.findAvailablePort();
    if (this._stopRequested) throw startupStoppedError();
    this.port = port;
    this.modelPath = modelPath;

    // Check for FFmpeg first - only use --convert flag if FFmpeg is available
    const ffmpegPath = this.getFFmpegPath();
    const serverBinaryDir = path.dirname(serverBinary);
    const spawnEnv = buildWhisperSpawnEnv({
      serverBinaryDir,
      ffmpegDir: ffmpegPath ? path.dirname(ffmpegPath) : null,
    });

    const args = buildWhisperServerArgs({
      modelPath,
      port: this.port,
      language: options.language,
      threads: threadResolution.threads,
      vadEnabled: options.vadEnabled === true,
      vadModelPath: options.vadModelPath || null,
      vadConfig: options.vadConfig,
    });

    // FFmpeg is required for pre-converting audio to 16kHz mono WAV
    this.canConvert = !!ffmpegPath;
    if (!ffmpegPath) {
      debugLogger.warn("FFmpeg not found - whisper-server will only accept 16kHz mono WAV");
    }

    debugLogger.debug("Starting whisper-server", {
      port: this.port,
      modelPath,
      args,
      cwd: serverBinaryDir,
      threads: threadResolution,
    });

    // A binary the OS refuses to start can throw here.
    let launchError = null;
    try {
      this.process = spawn(serverBinary, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: spawnEnv,
        cwd: serverBinaryDir,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      launchError = error;
      this.process = null;
      debugLogger.error("whisper-server could not be launched", {
        error: error.message,
        code: error.code,
      });
    }

    let stderrBuffer = "";
    let exitCode = null;
    let exitSignal = null;
    // The child reports its exit status at "exit", before "close" fills these in.
    const spawned = this.process;
    const getProcessInfo = () => ({
      stderr: stderrBuffer,
      exitCode: exitCode ?? spawned?.exitCode ?? null,
      signal: exitSignal ?? spawned?.signalCode ?? null,
    });

    if (this.process) {
      const spawned = this.process;
      sidecarPidFile.write("whisper", spawned.pid);

      spawned.stdout.on("data", (data) => {
        debugLogger.debug("whisper-server stdout", { data: data.toString().trim() });
      });

      spawned.stderr.on("data", (data) => {
        stderrBuffer += data.toString();
        debugLogger.debug("whisper-server stderr", { data: data.toString().trim() });
      });

      spawned.on("error", (error) => {
        debugLogger.error("whisper-server process error", { error: error.message });
        if (this.process === spawned) {
          this.ready = false;
        }
      });

      spawned.on("close", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        debugLogger.debug("whisper-server process exited", { code, signal });
        if (this.process === spawned) {
          this.ready = false;
          this.process = null;
          this.clearIdleTimer();
          this.stopHealthCheck();
          sidecarPidFile.clear("whisper");
        }
      });
    }

    try {
      if (launchError) throw launchError;
      await this.waitForReady(getProcessInfo, STARTUP_TIMEOUT_MS);
    } catch (err) {
      // An intentional stop() during startup is not a thread failure
      if (err.isStopped) throw err;
      // Changing thread counts cannot resolve a port failure.
      if (err.portConflict) {
        await this.stop({ internal: true });
        throw err;
      }
      // A binary that can't be launched (sync spawn throw or negative libuv
      // errno) fails the same way at any thread count
      const launchExitCode = getProcessInfo().exitCode;
      const isLaunchFailure =
        err === launchError || (typeof launchExitCode === "number" && launchExitCode < 0);
      if (!isLaunchFailure && shouldFallbackToDefaultThreads(threadResolution)) {
        const defaultThreadResolution = createThreadResolution(
          null,
          "auto-fallback",
          threadResolution.availableParallelism
        );
        debugLogger.warn("Auto whisper thread count failed, falling back to default", {
          selectedThreads: threadResolution.threads,
          availableParallelism: threadResolution.availableParallelism,
          stderr: stderrBuffer.slice(0, 200),
        });
        await this._stopForRestart(stopGen);
        this.threadSignature = getThreadSignature(threadResolution);
        return this._doStart(modelPath, {
          ...options,
          threadResolution: defaultThreadResolution,
        });
      }
      // A final CPU startup timeout can leave a live child with no health monitor.
      if (isLiveChild(this.process)) await this.stop({ internal: true });
      throw err;
    }

    this.startHealthCheck();

    debugLogger.info("whisper-server started successfully", {
      port: this.port,
      model: path.basename(modelPath),
      threads: threadResolution.threads || DEFAULT_WHISPER_THREADS,
      threadSource: threadResolution.source,
      availableParallelism: threadResolution.availableParallelism,
    });
  }

  async waitForReady(getProcessInfo, timeoutMs = STARTUP_TIMEOUT_MS) {
    // The wall clock can be stepped mid-startup (network time sync); elapsed
    // time is monotonic, so a step can neither expire nor extend the timeout.
    const startTime = performance.now();
    let pollCount = 0;

    // Poll every 100ms during startup (faster than ongoing health checks at 5000ms)
    // This saves 0-400ms average vs 500ms polling
    const STARTUP_POLL_INTERVAL_MS = 100;
    let lastOwner = null;
    let consecutiveUnknowns = 0;
    const child = this.process;
    const port = this.port;

    const stoppedOrReplaced = () =>
      this._stopRequested || this.port !== port || (this.process && this.process !== child);
    const assertStarting = async () => {
      if (stoppedOrReplaced()) throw startupStoppedError();
      if (!isLiveChild(this.process)) {
        // Node marks the child exited at "exit"; its last stderr and the exit
        // status the caller records arrive only at "close", once stdio drains.
        if (child && this.process === child) await waitForChildClose(child, CHILD_CLOSE_WAIT_MS);
        // A stop during that wait (its kill is often what brings "close") is a
        // stop, not a crash to fall back from.
        if (stoppedOrReplaced()) throw startupStoppedError();
        const info = getProcessInfo ? getProcessInfo() : {};
        // The bind error can follow a long (successful) model-load log.
        const bindError = info.stderr?.match(/couldn't bind to server socket[^\r\n]*/i)?.[0];
        const exitCode = info.exitCode ?? child?.exitCode;
        const details =
          bindError ||
          info.stderr?.trim().slice(0, 200) ||
          (exitCode != null ? `exit code: ${exitCode}` : "");
        const error = new Error(
          `whisper-server process died during startup${details ? `: ${details}` : ""}`
        );
        if (bindError) {
          this.takenPort = port;
          error.portConflict = true;
        }
        throw error;
      }
    };
    const markReady = () => {
      this.ready = true;
      debugLogger.debug("whisper-server ready", {
        startupTimeMs: Math.round(performance.now() - startTime),
        pollCount,
      });
    };

    while (performance.now() - startTime < timeoutMs) {
      await assertStarting();
      pollCount++;
      const portAnswered = await this.checkHealth();
      await assertStarting();
      lastOwner = null;
      if (portAnswered) {
        // The port was only probed free, and the model loads before the server
        // binds it: until then any process can listen there and answer. The
        // answer is the server's only once its listener is our child.
        lastOwner = await this.checkPortOwner();
        await assertStarting();
        if (lastOwner === "other") {
          this.takenPort = port;
          throw Object.assign(
            new Error(`another process is listening on whisper-server's port ${port}`),
            { portConflict: true }
          );
        }
        consecutiveUnknowns = lastOwner === "unknown" ? consecutiveUnknowns + 1 : 0;
        const unchecked =
          lastOwner === "unavailable" || consecutiveUnknowns >= MAX_UNKNOWN_OWNER_CHECKS;
        if (unchecked) warnPortOwnerUnchecked(debugLogger, "whisper-server", port, lastOwner);
        if (lastOwner === "child" || unchecked) return markReady();
      } else {
        consecutiveUnknowns = 0;
      }

      await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_INTERVAL_MS));
    }

    await assertStarting();
    if (lastOwner === "unknown") {
      warnPortOwnerUnchecked(debugLogger, "whisper-server", port, lastOwner);
      return markReady();
    }
    throw new Error(`whisper-server failed to start within ${timeoutMs}ms`);
  }

  // Who listens on the local server's port (see getPortListenerOwnership)
  checkPortOwner() {
    const child = this.process;
    if (!child) return Promise.resolve("none");
    return getPortListenerOwnership(this.port, child.pid);
  }

  checkHealth() {
    return new Promise((resolve) => {
      const req = http.request(
        {
          hostname: this.hostname,
          port: this.port,
          path: "/",
          method: "GET",
          timeout: HEALTH_CHECK_TIMEOUT_MS,
          // Never pooled: a kept-alive connection to whoever answered before the
          // server bound its port could otherwise carry a later request
          agent: false,
        },
        (res) => {
          resolve(true);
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
    this.healthCheckInterval = setInterval(async () => {
      if (!this.isRemote && !this.process) {
        this.stopHealthCheck();
        return;
      }
      if (!(await this.checkHealth())) {
        debugLogger.warn("whisper-server health check failed");
        this.ready = false;
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  stopHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  async transcribe(audioBuffer, options = {}) {
    // No idle stop while a request runs; the next one counts from its end.
    this._activeTranscriptions += 1;
    this.clearIdleTimer();
    try {
      return await this._transcribeTracked(audioBuffer, options);
    } finally {
      this._activeTranscriptions -= 1;
      this.resetIdleTimer();
      if (this._activeTranscriptions === 0) this.emit("transcriptions-settled");
    }
  }

  async _transcribeTracked(audioBuffer, options = {}) {
    if (!this.ready || (!this.process && !this.isRemote)) {
      throw new Error("whisper-server is not running");
    }

    // Debug: Log audio buffer info
    debugLogger.debug("whisper-server transcribe called", {
      bufferLength: audioBuffer?.length || 0,
      bufferType: audioBuffer?.constructor?.name,
      firstBytes:
        audioBuffer?.length >= 16
          ? Array.from(audioBuffer.slice(0, 16))
              .map((b) => b.toString(16).padStart(2, "0"))
              .join(" ")
          : "too short",
    });

    // signal is optional; only cancellable uploads pass one.
    const { language, initialPrompt, signal, skipDecoderThresholds, disableContextCarryover } =
      options;
    if (signal?.aborted) throw createAbortError("whisper-server transcription cancelled");

    // whisper.cpp wants 16 kHz mono PCM16; a renderer PCM tap delivers exactly that.
    let finalBuffer = audioBuffer;
    if (!isPcm16Mono16kWav(audioBuffer)) {
      if (!this.canConvert) {
        throw new Error("FFmpeg not found - required for audio conversion");
      }
      finalBuffer = await this._convertToWav(audioBuffer);
    }

    const boundary = `----WhisperBoundary${Date.now()}`;
    const parts = [];
    const fileName = "audio.wav";
    const contentType = "audio/wav";

    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`
    );
    parts.push(finalBuffer);
    parts.push("\r\n");

    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="language"\r\n\r\n` +
        `${language || "auto"}\r\n`
    );

    if (!skipDecoderThresholds) {
      for (const [name, value] of Object.entries(INFERENCE_DECODER_FIELDS)) {
        parts.push(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
            `${value}\r\n`
        );
      }
    }

    const audioSeconds =
      Math.max(0, finalBuffer.length - WAV_HEADER_BYTES) / PCM16_MONO_16K_BYTES_PER_SECOND;
    if (disableContextCarryover === true || audioSeconds > LONG_AUDIO_CONTEXT_CUTOFF_SECONDS) {
      parts.push(
        `--${boundary}\r\n` + `Content-Disposition: form-data; name="max_context"\r\n\r\n` + `0\r\n`
      );
    }

    // Add initial prompt for custom dictionary words
    if (initialPrompt) {
      parts.push(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="prompt"\r\n\r\n` +
          `${initialPrompt}\r\n`
      );
      // The prompt carries teammates' words, so only its size is logged at info.
      debugLogger.info("Using custom dictionary prompt", {
        promptLength: initialPrompt.length,
        promptTerms: initialPrompt.split(",").filter((term) => term.trim()).length,
      });
      debugLogger.debug("Custom dictionary prompt", { prompt: initialPrompt });
    }

    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="response_format"\r\n\r\n` +
        `json\r\n`
    );
    parts.push(`--${boundary}--\r\n`);

    const bodyParts = parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part));
    const body = Buffer.concat(bodyParts);

    const generation = this.startGeneration;
    const modelPath = this.modelPath;

    try {
      return await this._postInference(body, boundary, signal);
    } catch (err) {
      // A cancel is not a server failure: rethrow before the retry logic so it
      // never triggers a server restart.
      if (err?.name === "AbortError") throw err;
      return await this._retryAfterRequestFailure(
        err,
        body,
        boundary,
        generation,
        modelPath,
        signal
      );
    }
  }

  _postInference(body, boundary, signal) {
    // Multipart boilerplate adds under a kilobyte, so body length tracks audio length.
    const timeoutMs = computeTranscriptionTimeoutMs(body.length / PCM16_MONO_16K_BYTES_PER_SECOND);

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("whisper-server request cancelled"));
        return;
      }

      const startTime = Date.now();

      const req = http.request(
        {
          hostname: this.hostname,
          port: this.port,
          path: "/inference",
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": body.length,
          },
          timeout: timeoutMs,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => {
            removeAbortListener();
            debugLogger.debug("whisper-server transcription completed", {
              statusCode: res.statusCode,
              elapsed: Date.now() - startTime,
              responseLength: data.length,
              responsePreview: data.slice(0, 500),
            });

            if (res.statusCode !== 200) {
              reject(new Error(`whisper-server returned status ${res.statusCode}: ${data}`));
              return;
            }

            try {
              resolve(JSON.parse(data));
            } catch (e) {
              reject(new Error(`Failed to parse whisper-server response: ${e.message}`));
            }
          });
        }
      );

      // whisper-server has no mid-inference cancellation: destroying the
      // request frees this pipeline immediately, but the server finishes its
      // in-flight decode on its own.
      const onAbort = () => {
        req.destroy();
        reject(createAbortError("whisper-server request cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const removeAbortListener = () => signal?.removeEventListener("abort", onAbort);

      req.on("error", (error) => {
        removeAbortListener();
        const err = new Error(`whisper-server request failed: ${error.message}`);
        err.isConnectionError = true;
        err.code = error.code;
        reject(err);
      });
      req.on("timeout", () => {
        removeAbortListener();
        req.destroy();
        reject(new Error("whisper-server request timed out"));
      });

      req.write(body);
      req.end();
    });
  }

  async _retryAfterRequestFailure(err, body, boundary, generation, modelPath, signal) {
    if (!err?.isConnectionError || this.isRemote || this._stopRequested) throw err;
    if (this.startGeneration === generation) throw err;

    // Another start already replaced the server (a model reload): retry only
    // against a ready server holding the same model.
    const pending = this.startupPromise;
    if (pending) await pending.catch(() => {});
    if (
      !shouldRetryAfterServerReplaced({
        isConnectionError: true,
        isRemote: this.isRemote,
        stopRequested: this._stopRequested,
        ready: this.ready,
        sameModel: this.modelPath === modelPath,
      })
    ) {
      throw err;
    }
    return await this._postInference(body, boundary, signal);
  }

  async _convertToWav(audioBuffer) {
    const tempDir = getSafeTempDir();
    const timestamp = Date.now();
    const tempInputPath = path.join(tempDir, `whisper-input-${timestamp}.webm`);
    const tempWavPath = path.join(tempDir, `whisper-output-${timestamp}.wav`);

    try {
      fs.writeFileSync(tempInputPath, audioBuffer, { mode: 0o600 });
      await convertToWav(tempInputPath, tempWavPath, { sampleRate: 16000, channels: 1 });
      return fs.readFileSync(tempWavPath);
    } finally {
      for (const f of [tempInputPath, tempWavPath]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  async stop({ internal = false } = {}) {
    if (!internal) this.stopGeneration += 1;
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this._stop();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  async _stop() {
    this._stopRequested = true;
    this.ready = false;
    this.clearIdleTimer();
    this.stopHealthCheck();

    if (this.isRemote) {
      debugLogger.debug("Disconnecting from remote whisper-server");
      this.isRemote = false;
      this.hostname = "127.0.0.1";
      this.port = null;
      return;
    }

    if (!this.process) {
      return;
    }

    debugLogger.debug("Stopping whisper-server");
    const proc = this.process;

    if (proc.exitCode == null && proc.signalCode == null) {
      try {
        killProcess(proc, "SIGTERM");

        await new Promise((resolve) => {
          const timeout = setTimeout(() => {
            if (proc && proc.exitCode == null && proc.signalCode == null) {
              killProcess(proc, "SIGKILL");
            }
            resolve();
          }, 5000);
          timeout.unref?.();

          proc.once("close", () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      } catch (error) {
        debugLogger.error("Error stopping whisper-server", { error: error.message });
      }
    }

    if (this.process === proc || this.process === null) {
      this.process = null;
      this.ready = false;
      this.port = null;
      this.modelPath = null;
      sidecarPidFile.clear("whisper");
    }
    this.clearIdleTimer();
  }

  getStatus() {
    const running = this.ready && (this.process !== null || this.isRemote);
    return {
      available: this.isAvailable(),
      running,
      port: this.port,
      hostname: this.hostname,
      isRemote: this.isRemote,
      modelPath: this.modelPath,
      modelName: this.modelPath ? path.basename(this.modelPath, ".bin").replace("ggml-", "") : null,
    };
  }
}

module.exports = WhisperServerManager;
module.exports.IDLE_UNLOAD_TIMEOUT_MS = IDLE_UNLOAD_TIMEOUT_MS;
module.exports.buildWhisperServerArgs = buildWhisperServerArgs;
module.exports.buildWhisperSpawnEnv = buildWhisperSpawnEnv;
module.exports.INFERENCE_DECODER_FIELDS = INFERENCE_DECODER_FIELDS;
module.exports.LONG_AUDIO_CONTEXT_CUTOFF_SECONDS = LONG_AUDIO_CONTEXT_CUTOFF_SECONDS;
module.exports.getVadSignature = getVadSignature;
module.exports.resolveWhisperThreads = resolveWhisperThreads;
module.exports.shouldRetryAfterServerReplaced = shouldRetryAfterServerReplaced;
