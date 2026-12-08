// Gives the GPU memory of a local whisper-server back when another app needs it
// (#3601): a game started next to OpenWhispr otherwise competes with a model that
// sits idle between dictations. Opt-in (freeGpuMemoryUnderPressure) and NVIDIA
// only, since free VRAM comes from nvidia-smi; without it the guard does nothing.
//
// While a local GPU server runs or is unloaded by the guard, one nvidia-smi
// process reports free VRAM every second (`-lms`), so polling spawns nothing.
// Decisions come from whisperVramPolicy.js. Starting a dictation reloads an
// unloaded model at once when there is room, so it loads while the user speaks;
// otherwise the transcription starts the server itself, as it always has.
//
// A server that transcription starts on a GPU without room falls back to the CPU
// and keeps that GPU off for the session. Such a fallback, after the guard's
// unload, keeps the reload owed: once there is room again and nothing is using
// the server, the guard forgets the GPU failures the pressure caused and starts
// the server on its GPU again.
const { spawn, execFile } = require("child_process");
const debugLogger = require("./debugLogger");
const { resolveNvidiaSmiPath } = require("../utils/gpuDetection");
const { DICTATION_LIFECYCLE, normalizeDictationLifecycle } = require("./dictationLifecycle");
const {
  WHISPER_VRAM_DEFAULTS,
  decideWhisperVramAction,
  parseFreeVramMb,
  whisperVramRoomMb,
} = require("./whisperVramPolicy");

const CHECK_INTERVAL_MS = 5000;
// A sampler that keeps dying (driver gone, nvidia-smi refusing the query) is not
// restarted again this session.
const MAX_SAMPLER_FAILURES = 3;

function countNvidiaGpus(smiPath) {
  return new Promise((resolve) => {
    execFile(
      smiPath,
      ["--query-gpu=uuid", "--format=csv,noheader"],
      { timeout: 5000, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(0);
        resolve(
          String(stdout)
            .split("\n")
            .filter((line) => line.trim().startsWith("GPU-")).length
        );
      }
    );
  });
}

class WhisperVramGuard {
  constructor(whisperManager, deps = {}) {
    this.whisperManager = whisperManager;
    this.spawn = deps.spawn ?? spawn;
    this.resolveSmiPath = deps.resolveSmiPath ?? resolveNvidiaSmiPath;
    this.countGpus = deps.countGpus ?? countNvidiaGpus;
    this.onGpuStatusChanged = deps.onGpuStatusChanged ?? null;
    this.now = deps.now ?? Date.now;
    this.config = { ...WHISPER_VRAM_DEFAULTS, ...deps.config };
    this.checkIntervalMs = deps.checkIntervalMs ?? CHECK_INTERVAL_MS;

    this.enabled = false;
    this.dictationActive = false;
    this.holdUntil = 0;
    // { model, options, backend, failedBefore, freeBefore, footprintMb } while
    // the guard owes a reload
    this.unloaded = null;
    this.roomSince = null;
    this.acting = false;
    this.sampler = null;
    this.samplerFailures = 0;
    this.smiPath = undefined;
    this.gpuCount = undefined;
    this.loggedUnwatchable = false;
    this.checkTimer = null;
    this.lastFreeMb = null;
  }

  setEnabled(enabled) {
    const next = enabled === true;
    if (next === this.enabled) return;
    this.enabled = next;
    if (next) {
      debugLogger.info("Whisper VRAM guard on", { ...this.config }, "whisper");
      this._startChecks();
      return;
    }
    debugLogger.info("Whisper VRAM guard off", {}, "whisper");
    this._stopChecks();
    this._stopSampler();
    if (this.unloaded) this._reload("guard turned off");
  }

  // The dictation lifecycle from windowManager. Any state but idle counts as in use.
  setDictationState(state) {
    const active = normalizeDictationLifecycle(state) !== DICTATION_LIFECYCLE.IDLE;
    if (this.dictationActive && !active) this.holdUntil = this.now() + this.config.holdAfterUseMs;
    this.dictationActive = active;
    if (active && this.unloaded) this._reload("dictation started");
  }

  // The whisper model dictation uses now (null when dictation runs elsewhere). A
  // reload owed for another model lapses: the next transcription starts its own.
  setDictationModel(model) {
    if (this.unloaded && this.unloaded.model !== model) this.forgetUnloaded();
  }

  forgetUnloaded() {
    this.unloaded = null;
    this.roomSince = null;
  }

  // True while the guard keeps the model off its GPU, so a GPU fallback then is
  // expected and the guard undoes it.
  isHoldingGpuBack() {
    return this.enabled && !!this.unloaded;
  }

  stop() {
    this.enabled = false;
    this._stopChecks();
    this._stopSampler();
  }

  getStatus() {
    return {
      enabled: this.enabled,
      sampling: !!this.sampler,
      unloaded: !!this.unloaded,
      lastFreeMb: this.lastFreeMb,
    };
  }

  // "none", "starting", "gpu", "fallback" (off the backend the guard unloaded,
  // after a GPU failure that came since) or "other" (remote, or the CPU by choice).
  _serverState() {
    const sm = this.whisperManager?.serverManager;
    if (!sm) return "none";
    if (sm.isRemote) return "other";
    if (!sm.process) return "none";
    if (!sm.ready) return "starting";
    const backend = sm.useCuda ? "cuda" : sm.useVulkan ? "vulkan" : "cpu";
    if (this.unloaded && backend !== this.unloaded.backend && this._newGpuFailures().length > 0) {
      return "fallback";
    }
    return backend === "cpu" ? "other" : "gpu";
  }

  _newGpuFailures() {
    const failed = this.whisperManager?.getFailedGpuBackends?.() ?? [];
    return failed.filter((backend) => !this.unloaded?.failedBefore.includes(backend));
  }

  _inUse() {
    const manager = this.whisperManager;
    return (
      this.dictationActive ||
      (manager?._activeTranscriptions ?? 0) > 0 ||
      !!manager?.isRewarmingAfterWake?.()
    );
  }

  _busy() {
    return this.acting || this._inUse();
  }

  _hasRoom() {
    if (this.lastFreeMb == null) return true;
    return this.lastFreeMb >= whisperVramRoomMb(this.unloaded?.footprintMb ?? 0, this.config);
  }

  // Held for holdAfterUseMs after a dictation ends and after any transcription on
  // the server, so a meeting's chunks between pauses don't see it unloaded.
  _holdUntil() {
    const lastUsed = this.whisperManager?.lastTranscriptionEndedAt || 0;
    return Math.max(this.holdUntil, lastUsed ? lastUsed + this.config.holdAfterUseMs : 0);
  }

  // nvidia-smi must report the GPU the server runs on: the only NVIDIA GPU, or
  // the one TRANSCRIPTION_GPU_UUID pins a CUDA server to.
  _samplesServerGpu() {
    if (this.gpuCount === 1) return true;
    const sm = this.whisperManager?.serverManager;
    const backend = this.unloaded?.backend ?? (sm?.useCuda ? "cuda" : "vulkan");
    return backend === "cuda" && !!process.env.TRANSCRIPTION_GPU_UUID;
  }

  _startChecks() {
    if (this.checkTimer) return;
    this.checkTimer = setInterval(() => this._check(), this.checkIntervalMs);
    this.checkTimer.unref?.();
    this._check();
  }

  _stopChecks() {
    clearInterval(this.checkTimer);
    this.checkTimer = null;
  }

  // Samples only while there is something to watch: a local server on the GPU,
  // or one the guard unloaded and owes a reload.
  async _check() {
    const state = this._serverState();
    const needed = this.enabled && (state === "gpu" || state === "starting" || !!this.unloaded);
    if (!needed) {
      this._stopSampler();
      return;
    }
    if (this.sampler || this.samplerFailures >= MAX_SAMPLER_FAILURES) return;
    if (this.smiPath === undefined) {
      const resolved = await this.resolveSmiPath().catch(() => null);
      this.smiPath = resolved?.smiPath ?? null;
      if (!this.smiPath) debugLogger.info("Whisper VRAM guard idle: no nvidia-smi", {}, "whisper");
      else this.gpuCount = await this.countGpus(this.smiPath).catch(() => 0);
    }
    if (!this.smiPath || this.sampler || !this.enabled) return;
    if (!this._samplesServerGpu()) {
      if (!this.loggedUnwatchable) {
        this.loggedUnwatchable = true;
        debugLogger.info(
          "Whisper VRAM guard idle: can't tell which NVIDIA GPU the server uses",
          { gpuCount: this.gpuCount },
          "whisper"
        );
      }
      return;
    }
    this._startSampler();
  }

  _startSampler() {
    const gpu = process.env.TRANSCRIPTION_GPU_UUID || "0";
    const args = [
      "--query-gpu=memory.free",
      "--format=csv,noheader,nounits",
      `-lms=${this.config.sampleIntervalMs}`,
      `--id=${gpu}`,
    ];
    let proc;
    try {
      proc = this.spawn(this.smiPath, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      this.samplerFailures += 1;
      debugLogger.warn("Whisper VRAM sampler failed to start", { error: error.message }, "whisper");
      return;
    }
    this.sampler = proc;
    let buffered = "";
    proc.stdout?.on("data", (chunk) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop();
      for (const line of lines) {
        const freeMb = parseFreeVramMb(line);
        if (freeMb !== null) this._onSample(freeMb);
      }
    });
    const ended = (reason) => {
      if (this.sampler !== proc) return;
      this.sampler = null;
      if (proc.stoppedByGuard) return;
      this.samplerFailures += 1;
      debugLogger.warn("Whisper VRAM sampler ended", { reason }, "whisper");
    };
    proc.on("error", (error) => ended(error.message));
    proc.on("exit", (code) => ended(`exit ${code}`));
  }

  _stopSampler() {
    const proc = this.sampler;
    if (!proc) return;
    this.sampler = null;
    proc.stoppedByGuard = true;
    try {
      proc.kill();
    } catch {}
  }

  _onSample(freeMb) {
    this.lastFreeMb = freeMb;
    if (!this.enabled || this.acting) return;
    const state = this._serverState();
    // A server on its way up is judged once it is up (or has fallen back).
    if (state === "starting") return;

    if (this.unloaded) {
      // Measured once the server is gone: what unloading it gave back.
      if (state === "none" && this.unloaded.footprintMb == null) {
        this.unloaded.footprintMb = Math.max(0, freeMb - this.unloaded.freeBefore);
      }
      // Something else brought it back, on its GPU or on the CPU by choice.
      if (state === "gpu" || state === "other") this.forgetUnloaded();
    }

    const decision = decideWhisperVramAction(
      {
        gpuServerRunning: state === "gpu",
        unloaded: !!this.unloaded,
        busy: this._busy(),
        now: this.now(),
        holdUntil: this._holdUntil(),
        freeMb,
        roomSince: this.roomSince,
        footprintMb: this.unloaded?.footprintMb ?? 0,
      },
      this.config
    );
    this.roomSince = decision.roomSince;
    if (decision.action === "unload") this._unload(freeMb);
    else if (decision.action === "reload") this._reload(decision.reason);
  }

  async _unload(freeMb) {
    const manager = this.whisperManager;
    const sm = manager.serverManager;
    const model = manager.currentServerModel;
    if (!model) return;
    this.acting = true;
    this.unloaded = {
      model,
      options: { ...sm.lastStartOptions },
      backend: sm.useCuda ? "cuda" : "vulkan",
      failedBefore: manager.getFailedGpuBackends?.() ?? [],
      freeBefore: freeMb,
      footprintMb: null,
    };
    debugLogger.info("Unloading whisper-server: GPU memory is low", { freeMb, model }, "whisper");
    try {
      await manager.stopServer();
    } catch (error) {
      this.unloaded = null;
      debugLogger.warn("Whisper VRAM unload failed", { error: error.message }, "whisper");
    } finally {
      this.acting = false;
    }
    // A dictation that started while the server was stopping found the guard busy.
    if (this.unloaded && this.dictationActive) this._reload("dictation started");
  }

  async _reload(reason) {
    const unloaded = this.unloaded;
    if (!unloaded || this.acting) return;
    const manager = this.whisperManager;
    const fallback = this._serverState() === "fallback";
    const pressureFailures = fallback ? this._newGpuFailures() : [];
    // Loading into a GPU without room only falls back to the CPU, and a fallback
    // server keeps serving until nothing uses it.
    if (!this._hasRoom() || (fallback && this._inUse())) {
      if (!this.enabled) this.forgetUnloaded();
      return;
    }
    this.forgetUnloaded();
    this.acting = true;
    debugLogger.info(
      "Reloading whisper-server",
      { reason, model: unloaded.model, fromFallback: fallback },
      "whisper"
    );
    try {
      if (fallback) {
        for (const backend of pressureFailures) manager.forgetSessionGpuFailures?.(backend);
        await manager.stopServer();
      }
      const result = await manager.startServer(unloaded.model, {
        ...unloaded.options,
        ...manager.resolveGpuStartOptions(),
      });
      if (!result?.success) {
        debugLogger.warn("Whisper VRAM reload failed", { reason: result?.reason }, "whisper");
      }
    } catch (error) {
      debugLogger.warn("Whisper VRAM reload failed", { error: error.message }, "whisper");
    } finally {
      this.acting = false;
      if (fallback) this.onGpuStatusChanged?.();
    }
  }
}

module.exports = { WhisperVramGuard };
