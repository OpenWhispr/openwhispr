const {
  runLocalModelOperation,
  assertLocalModelOperation,
  localModelOperationSignal,
} = require("./localModelPolicyGate");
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
const { lowerWindowsInferencePriority } = require("./windowsInferencePriority");
const { BIN_SUBDIR: CUDA_BIN_SUBDIR } = require("./whisperCudaManager");
const { BIN_SUBDIR: VULKAN_BIN_SUBDIR } = require("./whisperVulkanManager");
const { sanitizeWhisperVadConfig, DEFAULT_WHISPER_VAD_CONFIG } = require("./whisperVadConfig");
const {
  computeTranscriptionTimeoutMs,
  PCM16_MONO_16K_BYTES_PER_SECOND,
} = require("./transcriptionTimeout");
const {
  describeLaunchError,
  extractWhisperGpuFailureReason,
} = require("./whisperGpuFailureReason");

const PORT_RANGE_START = 8178;
const PORT_RANGE_END = 8199;
const STARTUP_TIMEOUT_MS = 30000;
// Vulkan cold starts compile shaders and load the full model before the port binds. See #698.
const VULKAN_STARTUP_TIMEOUT_MS = 120000;
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const PROCESS_EXIT_WAIT_MS = 2000;
const PROCESS_EXIT_POLL_INTERVAL_MS = 50;
// With "unload when idle" on, a local server with no request for this long is
// stopped so its model leaves VRAM/RAM and a laptop dGPU can power down.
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
// whisper.cpp's whisper_tokenize enforces a 1024-token ceiling on initial_prompt
// and fails the request if exceeded. Capping at 900 UTF-8 bytes (matching
// WHISPER_PROMPT_CHARS in dictionaryPromptCap) keeps every language safely under
// 1024 tokens even under worst-case byte-fallback tokenization.
const WHISPER_MAX_PROMPT_BYTES = 900;

function sliceUtf8CodePoints(str, maxBytes) {
  let used = 0;
  let end = 0;
  for (const ch of str) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    end += ch.length;
  }
  return str.slice(0, end);
}

function capWhisperPrompt(prompt, maxBytes = WHISPER_MAX_PROMPT_BYTES) {
  if (typeof prompt !== "string") return "";
  const trimmed = prompt.trim();
  if (!trimmed || maxBytes <= 0) return "";
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return trimmed;

  const head = sliceUtf8CodePoints(trimmed, maxBytes);
  if (!head) return "";

  const nextChar = trimmed[head.length];
  const atBoundary = !nextChar || nextChar === "," || /\s/.test(nextChar) || /[,\s]$/.test(head);
  let cut = head;
  if (!atBoundary) {
    const lastComma = head.lastIndexOf(",");
    if (lastComma > 0 && head.slice(0, lastComma).replace(/[,\s]+$/, "")) {
      cut = head.slice(0, lastComma);
    } else {
      const wsMatch = head.match(/^(.*)\s+\S+$/s);
      if (wsMatch && wsMatch[1].replace(/[,\s]+$/, "")) {
        cut = wsMatch[1];
      }
    }
  }

  return cut.replace(/[,\s]+$/, "");
}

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

// An explicit option wins (set by the one-shot pin restart; -1 means
// "explicitly unpinned", so a stale env value must not resurface), else the
// persisted choice from a prior run.
function resolveVulkanDeviceIndex(options = {}) {
  if (Number.isInteger(options.vulkanDeviceIndex)) return options.vulkanDeviceIndex;
  const persisted = parseInt(process.env.WHISPER_VULKAN_DEVICE, 10);
  return Number.isInteger(persisted) && persisted >= 0 ? persisted : null;
}

function resolveVulkanDeviceName(options = {}) {
  if (typeof options.vulkanDeviceName === "string") return options.vulkanDeviceName.trim() || null;
  const persisted = String(process.env.WHISPER_VULKAN_DEVICE_NAME || "").trim();
  return persisted || null;
}

function getGpuSignature(options = {}) {
  const useCuda = options.useCuda === true;
  const useVulkan = !useCuda && options.useVulkan === true;
  if (useCuda) return "gpu:cuda";
  if (!useVulkan) return "gpu:cpu";
  const deviceIndex = resolveVulkanDeviceIndex(options);
  return `gpu:vulkan:${Number.isInteger(deviceIndex) && deviceIndex >= 0 ? deviceIndex : "default"}`;
}

// What "this GPU worked before" means for a fallback's `proven` flag: the same
// backend, device and model. A bigger model can run out of VRAM, and another
// card can be below the CUDA build's kernel floor, where this one worked.
function getGpuProofKey(gpuSignature, modelPath) {
  return `${gpuSignature}|${process.env.TRANSCRIPTION_GPU_UUID || ""}|${modelPath}`;
}

function buildWhisperSpawnEnv({
  serverBinaryDir,
  ffmpegDir = null,
  usingCuda,
  platform = process.platform,
  baseEnv = process.env,
}) {
  const env = { ...baseEnv };
  const pathSep = platform === "win32" ? ";" : ":";

  if (platform === "win32") {
    const safeTmp = getSafeTempDir();
    env.TEMP = safeTmp;
    env.TMP = safeTmp;
    // ggml prints no backtrace on Windows, but its handler setup asserts and
    // aborts when a ggml DLL from another build was loaded and unloaded in the
    // process first (llama.cpp's DLLs beside whisper-server did that in 1.12.1)
    env.GGML_NO_BACKTRACE = "1";
  }

  env.PATH =
    (ffmpegDir ? ffmpegDir + pathSep : "") + serverBinaryDir + pathSep + (baseEnv.PATH || "");
  if (platform === "linux" && usingCuda) {
    env.LD_LIBRARY_PATH = [serverBinaryDir, baseEnv.LD_LIBRARY_PATH].filter(Boolean).join(":");
  }

  // Select GPU by UUID + PCI_BUS_ID order so the device is unambiguous. See #531.
  if (usingCuda) {
    env.CUDA_DEVICE_ORDER = "PCI_BUS_ID";
    if (baseEnv.TRANSCRIPTION_GPU_UUID) {
      env.CUDA_VISIBLE_DEVICES = baseEnv.TRANSCRIPTION_GPU_UUID;
    }
  }

  return env;
}

function parseWhisperGpuBackend(output) {
  const match = String(output || "").match(
    /whisper_backend_init_gpu: using (CUDA|Vulkan)\d+ backend/i
  );
  return match ? match[1].toLowerCase() : null;
}

function buildWhisperServerArgs({
  modelPath,
  port,
  language,
  threads,
  vadEnabled = false,
  vadModelPath = null,
  vadConfig,
  gpuDeviceIndex = null,
}) {
  const args = ["--model", modelPath, "--host", "127.0.0.1", "--port", String(port)];

  if (threads) args.push("--threads", String(threads));

  // --device counts the logical GPU devices ggml registers, i.e. exactly the
  // indices whisper-server prints as "ggml_vulkan: N = ...". Do NOT use
  // GGML_VK_VISIBLE_DEVICES here: it takes raw physical enumeration indices,
  // which diverge from the printed ones whenever a device is filtered out
  // (lavapipe, dual-driver dedupe).
  if (Number.isInteger(gpuDeviceIndex) && gpuDeviceIndex >= 0) {
    args.push("--device", String(gpuDeviceIndex));
  }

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

// ggml-vulkan prints one line per usable device on startup, e.g.
// "ggml_vulkan: 0 = Intel(R) UHD Graphics 770 (Intel Corporation) | uma: 1 | fp16: 1 | ..."
// The leading number is the logical index --device selects; uma: 1 marks an
// integrated (host-memory) device. Format verified against the pinned
// OpenWhispr/whisper.cpp tag (ggml-vulkan.cpp, ggml_vk_print_gpu_info).
const VULKAN_DEVICE_LINE = /^ggml_vulkan: (\d+) = (.+?) \((.+?)\) \| uma: ([01]) \|/gm;

function parseVulkanDevices(stderr) {
  const devices = [];
  for (const match of String(stderr || "").matchAll(VULKAN_DEVICE_LINE)) {
    devices.push({
      index: parseInt(match[1], 10),
      name: match[2],
      driver: match[3],
      uma: parseInt(match[4], 10),
    });
  }
  return devices;
}

function resolveVulkanPinAction({ devices, appliedPin, preferredDeviceName } = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const findDiscrete = () =>
    (preferredDeviceName && list.find((d) => d.uma === 0 && d.name === preferredDeviceName)) ||
    list.find((d) => d.uma === 0);
  const pinResult = (device) => ({
    action: "pin",
    index: device.index,
    ...(device.name ? { name: device.name } : {}),
  });

  if (appliedPin != null && appliedPin >= 0) {
    // Format drift -> no devices parsed -> never clear a working pin blindly.
    if (list.length === 0) return { action: "none" };
    // A persisted pin that no longer resolves to a device (hardware change)
    // must be dropped, or ggml silently runs on CPU forever.
    const pinned = list.find((d) => d.index === appliedPin);
    if (!pinned) return { action: "clear" };

    if (pinned.uma === 1) {
      // Vulkan device order can swap after sleep/resume or driver resets; a
      // persisted pin that now points to an iGPU must move to a discrete GPU
      // (or clear when the discrete GPU is already default device 0).
      const discrete = findDiscrete();
      if (!discrete) return { action: "none" };
      return discrete.index === 0 ? { action: "clear" } : pinResult(discrete);
    }

    if (preferredDeviceName && pinned.name !== preferredDeviceName) {
      const preferred = list.find((d) => d.uma === 0 && d.name === preferredDeviceName);
      if (preferred) {
        return preferred.index === 0 ? { action: "clear" } : pinResult(preferred);
      }
    }
    return { action: "none" };
  }

  // ggml defaults to device 0; only intervene when that default is an iGPU
  // and a discrete device is available. See #1606.
  const defaultDevice = list.find((d) => d.index === 0);
  if (list.length >= 2 && defaultDevice?.uma === 1) {
    const discrete = findDiscrete();
    if (discrete) return pinResult(discrete);
  }
  return { action: "none" };
}

function shouldFallbackToCpuAfterRequestError({
  isConnectionError,
  useGpu,
  isRemote,
  stopRequested,
  generationChanged,
  processExited,
}) {
  // A local GPU whisper-server that drops the connection and dies mid-request crashed
  // (e.g. CUDA aborting on an unsupported GPU at the first kernel launch): retry on CPU.
  // Skip remote/CPU servers, intentional stops, and restarts.
  return (
    !!isConnectionError &&
    !!useGpu &&
    !isRemote &&
    !stopRequested &&
    !generationChanged &&
    !!processExited
  );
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
    this.useCuda = false;
    this.useVulkan = false;
    this.activeGpuBackend = null;
    this.startGeneration = 0;
    this.stopGeneration = 0;
    this._stopRequested = false;
    this.vadSignature = "vad:off";
    this.threadSignature = "threads:default";
    this.gpuSignature = "gpu:cpu";
    this.gpuFallbackActive = false;
    this.lastStartOptions = {};
    // Output and exit of the last spawned server, read when a GPU server that
    // started fine dies mid-transcription (_fallbackAndRetry). See #1736.
    this._lastProcessInfo = null;
    // Off by default: the model stays resident between dictations (#766).
    this.unloadWhenIdle = false;
    this.idleTimer = null;
    this._activeTranscriptions = 0;
    this._idleHolds = new Set();
    this.stopPromise = null;
    this._startingModelPath = null;
    // GPU setups (getGpuProofKey) that started, and that completed a
    // transcription, since launch. A later failure at the same stage is passing
    // (sleep, a driver reset), not a GPU that can never work, so the fallback
    // events report it as `proven`. The stages are kept apart because a CUDA
    // build below the card's kernel floor starts fine and only crashes at its
    // first inference. See #2265.
    this.gpuProofKey = null;
    this.startedGpuKeys = new Set();
    this.transcribedGpuKeys = new Set();
  }

  // A re-downloaded or removed pack is a different binary: what the old one
  // proved no longer counts.
  forgetGpuProofs(backend) {
    for (const keys of [this.startedGpuKeys, this.transcribedGpuKeys]) {
      for (const key of keys) {
        if (key.startsWith(`gpu:${backend}`)) keys.delete(key);
      }
    }
  }

  getFFmpegPath() {
    if (this.cachedFFmpegPath) return this.cachedFFmpegPath;

    try {
      let ffmpegPath = require("ffmpeg-static");
      ffmpegPath = path.normalize(ffmpegPath);

      if (process.platform === "win32" && !ffmpegPath.endsWith(".exe")) {
        ffmpegPath += ".exe";
      }

      // Try unpacked ASAR path first (production builds unpack ffmpeg-static)
      const unpackedPath = ffmpegPath.includes("app.asar")
        ? ffmpegPath.replace(/app\.asar([/\\])/, "app.asar.unpacked$1")
        : null;

      if (unpackedPath && fs.existsSync(unpackedPath)) {
        // Ensure executable permissions on non-Windows
        if (process.platform !== "win32") {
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
        if (process.platform !== "win32") {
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
    const systemCandidates =
      process.platform === "darwin"
        ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
        : process.platform === "win32"
          ? ["C:\\ffmpeg\\bin\\ffmpeg.exe"]
          : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];

    for (const candidate of systemCandidates) {
      if (fs.existsSync(candidate)) {
        this.cachedFFmpegPath = candidate;
        return candidate;
      }
    }

    const pathEnv = process.env.PATH || "";
    const pathSep = process.platform === "win32" ? ";" : ":";
    const pathDirs = pathEnv.split(pathSep).map((entry) => entry.replace(/^"|"$/g, ""));
    const pathBinary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

    for (const dir of pathDirs) {
      if (!dir) continue;
      const candidate = path.join(dir, pathBinary);
      if (!fs.existsSync(candidate)) continue;
      if (process.platform !== "win32") {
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

  getServerBinaryPath(options = {}) {
    const gpuBackend = options.preferCuda ? "cuda" : options.preferVulkan ? "vulkan" : null;
    if (gpuBackend) {
      const ext = process.platform === "win32" ? ".exe" : "";
      const gpuBinary = `whisper-server-${process.platform}-${process.arch}-${gpuBackend}${ext}`;
      const subdir = gpuBackend === "cuda" ? CUDA_BIN_SUBDIR : VULKAN_BIN_SUBDIR;
      const gpuPath = path.join(app.getPath("userData"), "bin", subdir, gpuBinary);
      if (isExecutableFile(gpuPath)) return gpuPath;
    }

    const platform = process.platform;
    const arch = process.arch;
    const platformArch = `${platform}-${arch}`;
    const binaryName =
      platform === "win32"
        ? `whisper-server-${platformArch}.exe`
        : `whisper-server-${platformArch}`;
    const genericName = platform === "win32" ? "whisper-server.exe" : "whisper-server";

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
    return runLocalModelOperation(
      this,
      "transcription",
      this.localModelIdForPath?.(modelPath),
      () => this._policyAllowedStart(modelPath, options),
      { memoryOnly: options.policyMemoryOnly === true, onAbort: () => this.stop() }
    );
  }

  async _policyAllowedStart(modelPath, options = {}) {
    const stopGen = this.stopGeneration;
    const threadResolution = resolveWhisperThreads(options);
    const nextThreadSignature = getThreadSignature(threadResolution);
    const nextVadSignature = getVadSignature(options);
    const nextGpuSignature = getGpuSignature(options);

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
      // Never replace a model while it is serving a request. A GPU fallback
      // restarts from inside its own request, so it can't wait for that to end.
      if (
        !this.isRemote &&
        this._activeTranscriptions > 0 &&
        this.modelPath !== modelPath &&
        options.pinGpuFallback === undefined
      ) {
        await new Promise((resolve) => this.once("transcriptions-settled", resolve));
        if (this.stopGeneration !== stopGen) throw startupStoppedError();
        continue;
      }
      break;
    }

    // Remember the options so a wake re-warm can reload with the same VAD/thread
    // signature and survive start()'s no-op guard on the next dictation. See #766.
    this.lastStartOptions = { ...options };
    delete this.lastStartOptions.policyMemoryOnly;
    // Belongs to this one fallback: a later start judges its GPU afresh
    delete this.lastStartOptions.cascadeProven;
    delete this.lastStartOptions.pinGpuFallback;
    delete this.lastStartOptions.stopGen;

    // gpuFallbackActive pins a fallback session to its working CPU server: a
    // later request that still resolves to a GPU backend must not tear the
    // session down for a GPU cold start mid-dictation. stop() clears the pin,
    // so pack downloads, explicit retries, and app restarts get a fresh GPU
    // attempt.
    if (
      this.ready &&
      this.modelPath === modelPath &&
      !this.isRemote &&
      this.vadSignature === nextVadSignature &&
      this.threadSignature === nextThreadSignature &&
      (this.gpuSignature === nextGpuSignature || this.gpuFallbackActive)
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
      // Set the CPU fallback pin before startupPromise resolves so callers
      // waiting on a mismatched GPU signature hit the fast-path instead of
      // tearing down the new fallback server.
      if (options.pinGpuFallback === true && !this.useVulkan) {
        this.gpuFallbackActive = true;
      }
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
      debugLogger.info("whisper-server idle timeout reached, stopping to free GPU/RAM", {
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
    const usingCuda = options.useCuda || false;
    const usingVulkan = !usingCuda && (options.useVulkan || false);
    const threadResolution = options.threadResolution || resolveWhisperThreads(options);
    const serverBinary = this.getServerBinaryPath(
      usingCuda ? { preferCuda: true } : usingVulkan ? { preferVulkan: true } : {}
    );
    if (!serverBinary) throw new Error("whisper-server binary not found");
    if (!fs.existsSync(modelPath)) throw new Error(`Model file not found: ${modelPath}`);

    const port = await this.findAvailablePort();
    if (this._stopRequested) throw startupStoppedError();
    this.port = port;
    this.modelPath = modelPath;
    this.useCuda = usingCuda;
    this.useVulkan = usingVulkan;
    this.activeGpuBackend = null;

    // Pin Vulkan to a specific device (see resolveVulkanDeviceIndex; the
    // one-shot restart below passes the explicit index).
    const vulkanDeviceIndex = usingVulkan ? resolveVulkanDeviceIndex(options) : null;

    // Track what this server actually runs, not what start() was asked for:
    // the GPU-failure fallback and the one-shot Vulkan pin restart re-enter
    // _doStart with corrected flags, and the guard in start() must no-op on
    // the next request with the same resolved flags instead of restart-looping.
    this.gpuSignature = getGpuSignature({
      useCuda: usingCuda,
      useVulkan: usingVulkan,
      vulkanDeviceIndex: vulkanDeviceIndex ?? -1,
    });
    const gpuProofKey =
      usingCuda || usingVulkan ? getGpuProofKey(this.gpuSignature, modelPath) : null;
    this.gpuProofKey = gpuProofKey;

    // Check for FFmpeg first - only use --convert flag if FFmpeg is available
    const ffmpegPath = this.getFFmpegPath();
    const serverBinaryDir = path.dirname(serverBinary);
    const spawnEnv = buildWhisperSpawnEnv({
      serverBinaryDir,
      ffmpegDir: ffmpegPath ? path.dirname(ffmpegPath) : null,
      usingCuda,
    });

    const args = buildWhisperServerArgs({
      modelPath,
      port: this.port,
      language: options.language,
      threads: threadResolution.threads,
      vadEnabled: options.vadEnabled === true,
      vadModelPath: options.vadModelPath || null,
      vadConfig: options.vadConfig,
      gpuDeviceIndex: vulkanDeviceIndex,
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
      cuda: usingCuda,
      vulkan: usingVulkan,
      vulkanDeviceIndex,
      threads: threadResolution,
    });

    assertLocalModelOperation(this);
    // A binary the OS refuses to start can throw here (see describeLaunchError),
    // e.g. a GPU pack Smart App Control blocks (#3511). It takes the same GPU
    // fallback below as a server that dies at startup.
    let launchError = null;
    try {
      this.process = spawn(serverBinary, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: spawnEnv,
        cwd: serverBinaryDir,
        detached: process.platform !== "win32",
      });
      lowerWindowsInferencePriority(this.process?.pid);
    } catch (error) {
      launchError = error;
      this.process = null;
      debugLogger.error("whisper-server could not be launched", {
        error: error.message,
        code: error.code,
        cuda: usingCuda,
        vulkan: usingVulkan,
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
    this._lastProcessInfo = getProcessInfo;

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
          this.activeGpuBackend = null;
          this.clearIdleTimer();
          this.stopHealthCheck();
          sidecarPidFile.clear("whisper");
        }
      });
    }

    const startupTimeoutMs = usingVulkan ? VULKAN_STARTUP_TIMEOUT_MS : STARTUP_TIMEOUT_MS;
    let pinAction = { action: "none" };
    try {
      if (launchError) throw launchError;
      await this.waitForReady(getProcessInfo, startupTimeoutMs);
      if (usingVulkan && !options.vulkanPinChecked) {
        pinAction = resolveVulkanPinAction({
          devices: parseVulkanDevices(stderrBuffer),
          appliedPin: vulkanDeviceIndex,
          preferredDeviceName: resolveVulkanDeviceName(options),
        });
      }
      const expectedBackend = usingCuda ? "cuda" : usingVulkan ? "vulkan" : null;
      const activeBackend = parseWhisperGpuBackend(stderrBuffer);
      // A pin restart below settles the device first: a pin to a device that
      // is gone leaves the server without its GPU until the pin is cleared.
      if (expectedBackend && activeBackend !== expectedBackend && pinAction.action === "none") {
        const error = new Error("server started without initializing its GPU backend");
        error.gpuBackendMissing = true;
        throw error;
      }
      this.activeGpuBackend = activeBackend;
    } catch (err) {
      // An intentional stop() during startup is not a GPU/thread failure
      if (err.isStopped) throw err;
      // Changing backends or thread counts cannot resolve a port failure.
      if (err.portConflict) {
        await this.stop({ internal: true });
        throw err;
      }
      if (usingCuda || usingVulkan) {
        // A GPU server can exit early, die during model load, hang, or come up
        // without its GPU. stop() reaps it before trying the next available
        // backend. The reason travels with the event so it is saved beside the
        // failure and shown on the GPU card (#1736). A server that came up on the
        // CPU neither exited nor timed out: its log or the check itself says why.
        // A CPU fallback is announced after the CPU start settles, failed or not:
        // the bundled build can run on the GPU itself (#2168).
        let reason;
        if (err === launchError) {
          reason = describeLaunchError(err);
        } else if (err.gpuBackendMissing) {
          reason = extractWhisperGpuFailureReason(getProcessInfo()) || err.message;
        } else {
          reason = extractWhisperGpuFailureReason({
            ...getProcessInfo(),
            timeoutMs: startupTimeoutMs,
          });
        }
        const backend = usingCuda ? "cuda" : "vulkan";
        const fallbackToVulkan = usingCuda && options.fallbackToVulkan === true;
        debugLogger.warn(
          fallbackToVulkan
            ? "CUDA whisper-server failed, trying Vulkan"
            : `${backend} whisper-server failed, falling back to CPU`,
          { error: err.message, exitCode: getProcessInfo().exitCode, reason }
        );
        const proven = this.startedGpuKeys.has(gpuProofKey) || options.cascadeProven === true;
        if (fallbackToVulkan) {
          this.emit("cuda-fallback", { reason, fallbackBackend: "vulkan", proven });
        }
        await this._stopForRestart(stopGen);
        this.gpuFallbackActive = !fallbackToVulkan;
        const fallbackOptions = { ...options, useCuda: false, useVulkan: fallbackToVulkan };
        delete fallbackOptions.fallbackToVulkan;
        // Vulkan is only tried when CUDA fails, so on a machine where CUDA
        // works it never starts on its own. When the CUDA that failed had
        // worked, Vulkan on the same GPU failing next shares the cause.
        if (fallbackToVulkan) fallbackOptions.cascadeProven = proven;
        try {
          return await this._doStart(modelPath, fallbackOptions);
        } finally {
          if (!fallbackToVulkan) {
            this.emit(backend === "cuda" ? "cuda-fallback" : "gpu-fallback", {
              reason,
              fallbackBackend: this.activeGpuBackend ?? "cpu",
              proven,
            });
          }
        }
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

    // One-shot after the server is up: if ggml defaulted to an integrated GPU
    // while a discrete one is available, restart pinned to the discrete device
    // (and drop a persisted pin that no longer resolves). vulkanPinChecked
    // bounds this to a single extra start; if the pinned restart fails, the
    // catch above falls back to CPU as usual. See #1606.
    if (pinAction.action === "pin") {
      debugLogger.info("Restarting Vulkan server pinned to discrete GPU", {
        index: pinAction.index,
        ...(pinAction.name ? { name: pinAction.name } : {}),
        previousPin: vulkanDeviceIndex,
      });
      this.emit("vulkan-device-pinned", {
        index: pinAction.index,
        ...(pinAction.name ? { name: pinAction.name } : {}),
      });
      await this._stopForRestart(stopGen);
      return this._doStart(modelPath, {
        ...options,
        vulkanDeviceIndex: pinAction.index,
        vulkanDeviceName: pinAction.name || "",
        vulkanPinChecked: true,
      });
    }
    if (pinAction.action === "clear") {
      debugLogger.warn("Persisted Vulkan device pin is stale; clearing it", {
        appliedPin: vulkanDeviceIndex,
      });
      this.emit("vulkan-device-pin-cleared");
      await this._stopForRestart(stopGen);
      return this._doStart(modelPath, {
        ...options,
        vulkanDeviceIndex: -1,
        vulkanDeviceName: "",
        vulkanPinChecked: true,
      });
    }

    if (gpuProofKey) this.startedGpuKeys.add(gpuProofKey);
    this.startHealthCheck();

    debugLogger.info("whisper-server started successfully", {
      port: this.port,
      model: path.basename(modelPath),
      cuda: this.useCuda,
      vulkan: this.useVulkan,
      gpuBackend: this.activeGpuBackend,
      threads: threadResolution.threads || DEFAULT_WHISPER_THREADS,
      threadSource: threadResolution.source,
      availableParallelism: threadResolution.availableParallelism,
    });

    // The bundled whisper-server can itself be a GPU build (a distro package
    // that compiles it with CUDA, #2168): it runs on the GPU with no pack.
    if (!usingCuda && !usingVulkan && this.activeGpuBackend) this.emit("bundled-gpu");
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
        // The bind error can follow a long (successful) GPU initialization log.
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
    // Nothing to authorize once stopped, which clears the model: that's the
    // ordinary not-running error, not a refusal of a model nobody named.
    if (this.isRemote || !this.ready || !this.process)
      return this._policyAllowedTranscribe(audioBuffer, options);
    return runLocalModelOperation(
      this,
      "transcription",
      this.localModelIdForPath?.(this.modelPath),
      () =>
        this._policyAllowedTranscribe(audioBuffer, {
          ...options,
          signal: localModelOperationSignal(this, options.signal),
        }),
      { onAbort: () => this.stop() }
    );
  }

  async _policyAllowedTranscribe(audioBuffer, options = {}) {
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

    // Add initial prompt for custom dictionary words, defensively capped to stay
    // safely under whisper.cpp's 1024-token whisper_tokenize ceiling.
    const prompt = capWhisperPrompt(initialPrompt);
    if (prompt) {
      if (prompt !== initialPrompt.trim()) {
        debugLogger.warn("Truncated oversized local Whisper prompt to stay under token limit", {
          originalBytes: Buffer.byteLength(initialPrompt, "utf8"),
          cappedBytes: Buffer.byteLength(prompt, "utf8"),
          maxBytes: WHISPER_MAX_PROMPT_BYTES,
        });
      }
      parts.push(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="prompt"\r\n\r\n` +
          `${prompt}\r\n`
      );
      // The prompt carries teammates' words, so only its size is logged at info.
      debugLogger.info("Using custom dictionary prompt", {
        promptLength: prompt.length,
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        promptTerms: prompt.split(",").filter((term) => term.trim()).length,
      });
      debugLogger.debug("Custom dictionary prompt", { prompt });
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
    const gpuProofKey = this.useCuda || this.useVulkan ? this.gpuProofKey : null;
    // Where this request's output starts in the server's stderr: a crash is
    // explained by what the failing request printed, not by earlier requests
    const stderrMark = {
      processInfo: this._lastProcessInfo,
      offset: this._lastProcessInfo?.().stderr.length ?? 0,
    };

    try {
      const result = await this._postInference(body, boundary, signal);
      if (gpuProofKey) this.transcribedGpuKeys.add(gpuProofKey);
      return result;
    } catch (err) {
      // A cancel is not a server failure: rethrow before the retry/CPU-fallback
      // logic so it never triggers a server restart.
      if (err?.name === "AbortError") throw err;
      return await this._retryAfterRequestFailure(
        err,
        body,
        boundary,
        generation,
        modelPath,
        stderrMark,
        signal
      );
    }
  }

  _postInference(body, boundary, signal) {
    if (!this.isRemote) signal = localModelOperationSignal(this, signal);
    // Multipart boilerplate adds under a kilobyte, so body length tracks audio length.
    const timeoutMs = computeTranscriptionTimeoutMs(body.length / PCM16_MONO_16K_BYTES_PER_SECOND);

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("whisper-server request cancelled"));
        return;
      }

      const startTime = Date.now();
      let settled = false;
      let onAbort;
      const removeAbortListener = () => signal?.removeEventListener("abort", onAbort);
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        removeAbortListener();
        if (err) reject(err);
        else resolve(value);
      };
      const rejectConnectionError = (error) => {
        const err = new Error(`whisper-server request failed: ${error.message}`);
        err.isConnectionError = true;
        if (error.code !== undefined) err.code = error.code;
        finish(err);
      };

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
          // Decode once at the end: a multi-byte character can straddle two reads
          const chunks = [];
          res.on("data", (chunk) => {
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            const data = Buffer.concat(chunks).toString("utf8");
            debugLogger.debug("whisper-server transcription completed", {
              statusCode: res.statusCode,
              elapsed: Date.now() - startTime,
              responseLength: data.length,
              responsePreview: data.slice(0, 500),
            });

            if (res.statusCode !== 200) {
              finish(new Error(`whisper-server returned status ${res.statusCode}: ${data}`));
              return;
            }

            try {
              finish(null, JSON.parse(data));
            } catch (e) {
              finish(new Error(`Failed to parse whisper-server response: ${e.message}`));
            }
          });
          res.on("error", rejectConnectionError);
          res.on("close", () => {
            if (!res.complete) {
              rejectConnectionError(new Error("response closed prematurely"));
            }
          });
        }
      );

      // whisper-server has no mid-inference cancellation: destroying the
      // request frees this pipeline immediately, but the server finishes its
      // in-flight decode on its own.
      onAbort = () => {
        finish(createAbortError("whisper-server request cancelled"));
        req.destroy();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", rejectConnectionError);
      req.on("timeout", () => {
        finish(new Error("whisper-server request timed out"));
        req.destroy();
      });

      req.write(body);
      req.end();
    });
  }

  async _retryAfterRequestFailure(err, body, boundary, generation, modelPath, stderrMark, signal) {
    if (!err?.isConnectionError || this.isRemote || this._stopRequested) throw err;

    if (this.startGeneration === generation) {
      if (!this.useCuda && !this.useVulkan) throw err;

      // The child's close handler clears this.process; wait for it so a crash is told
      // apart from a server that merely refused this one request.
      const processExited = await this._waitForProcessExit(PROCESS_EXIT_WAIT_MS);
      if (
        this.startGeneration === generation &&
        shouldFallbackToCpuAfterRequestError({
          isConnectionError: true,
          useGpu: this.useCuda || this.useVulkan,
          isRemote: this.isRemote,
          stopRequested: this._stopRequested,
          generationChanged: false,
          processExited,
        })
      ) {
        return await this._fallbackAndRetry(body, boundary, modelPath, stderrMark, signal);
      }
      if (this.startGeneration === generation) throw err;
    }

    // Another start already replaced the crashed server (concurrent fallback or
    // model reload): retry only against a ready server holding the same model.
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
    try {
      return await this._postInference(body, boundary, signal);
    } catch (retryErr) {
      // The replacement can be another doomed GPU server (a peer restarted with the
      // GPU flags still set): give it the same one-shot crash check before giving up.
      if (
        !retryErr?.isConnectionError ||
        this._stopRequested ||
        (!this.useCuda && !this.useVulkan)
      ) {
        throw retryErr;
      }
      const exited = await this._waitForProcessExit(PROCESS_EXIT_WAIT_MS);
      if (!exited || this._stopRequested) throw retryErr;
      return await this._fallbackAndRetry(body, boundary, modelPath, stderrMark, signal);
    }
  }

  async _fallbackAndRetry(body, boundary, modelPath, stderrMark, signal) {
    signal?.throwIfAborted();
    assertLocalModelOperation(this);
    const backend = this.useCuda ? "cuda" : "vulkan";
    const proven = this.transcribedGpuKeys.has(this.gpuProofKey);
    const fallbackToVulkan = backend === "cuda" && this.lastStartOptions.fallbackToVulkan === true;
    // Read the crashed server's output now (the start below replaces it),
    // from where the failing request began. A peer's replacement server is a
    // different process, so its output is read whole.
    const processInfo = this._lastProcessInfo();
    const offset = stderrMark.processInfo === this._lastProcessInfo ? stderrMark.offset : 0;
    const reason = extractWhisperGpuFailureReason({
      ...processInfo,
      stderr: processInfo.stderr.slice(offset),
    });
    debugLogger.warn(
      fallbackToVulkan
        ? "CUDA whisper-server died during transcription, trying Vulkan"
        : `${backend} whisper-server died during transcription, falling back to CPU`,
      {
        port: this.port,
        model: modelPath ? path.basename(modelPath) : null,
        reason,
      }
    );
    if (fallbackToVulkan) {
      this.emit("cuda-fallback", { reason, fallbackBackend: "vulkan", proven });
    }
    const fallbackOptions = {
      ...this.lastStartOptions,
      useCuda: false,
      useVulkan: fallbackToVulkan,
      pinGpuFallback: !fallbackToVulkan,
    };
    delete fallbackOptions.fallbackToVulkan;
    if (fallbackToVulkan) fallbackOptions.cascadeProven = proven;
    await this.start(modelPath, fallbackOptions);
    this.gpuFallbackActive = !this.useVulkan;
    // Emit only once the server is up: it tells whether CPU is in use, or a
    // bundled GPU build of whisper-server (#2168)
    if (!fallbackToVulkan) {
      this.emit(backend === "cuda" ? "cuda-fallback" : "gpu-fallback", {
        reason,
        fallbackBackend: this.activeGpuBackend ?? "cpu",
        proven,
      });
    }
    return await this._postInference(body, boundary, signal);
  }

  async _waitForProcessExit(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.process) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, PROCESS_EXIT_POLL_INTERVAL_MS));
    }
    return true;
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
    this.gpuFallbackActive = false;
    this.activeGpuBackend = null;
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
      this.activeGpuBackend = null;
      sidecarPidFile.clear("whisper");
    }
    this.clearIdleTimer();
  }

  getStatus() {
    const running = this.ready && (this.process !== null || this.isRemote);
    const gpuBackend = this.activeGpuBackend;
    return {
      available: this.isAvailable(),
      running,
      port: this.port,
      hostname: this.hostname,
      isRemote: this.isRemote,
      modelPath: this.modelPath,
      modelName: this.modelPath ? path.basename(this.modelPath, ".bin").replace("ggml-", "") : null,
      // What the server is actually running on right now — the UI must never
      // infer this from "the GPU pack is downloaded" (see the CPU fallbacks)
      gpuBackend,
      gpuAccelerated: running && !this.isRemote && gpuBackend !== null,
    };
  }
}

module.exports = WhisperServerManager;
module.exports.IDLE_UNLOAD_TIMEOUT_MS = IDLE_UNLOAD_TIMEOUT_MS;
module.exports.buildWhisperServerArgs = buildWhisperServerArgs;
module.exports.buildWhisperSpawnEnv = buildWhisperSpawnEnv;
module.exports.INFERENCE_DECODER_FIELDS = INFERENCE_DECODER_FIELDS;
module.exports.LONG_AUDIO_CONTEXT_CUTOFF_SECONDS = LONG_AUDIO_CONTEXT_CUTOFF_SECONDS;
module.exports.WHISPER_MAX_PROMPT_BYTES = WHISPER_MAX_PROMPT_BYTES;
module.exports.capWhisperPrompt = capWhisperPrompt;
module.exports.parseVulkanDevices = parseVulkanDevices;
module.exports.resolveVulkanPinAction = resolveVulkanPinAction;
module.exports.getVadSignature = getVadSignature;
module.exports.getGpuSignature = getGpuSignature;
module.exports.parseWhisperGpuBackend = parseWhisperGpuBackend;
module.exports.resolveWhisperThreads = resolveWhisperThreads;
module.exports.shouldFallbackToCpuAfterRequestError = shouldFallbackToCpuAfterRequestError;
module.exports.shouldRetryAfterServerReplaced = shouldRetryAfterServerReplaced;
