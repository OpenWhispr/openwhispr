const path = require("path");
const { EventEmitter } = require("events");
const { app, utilityProcess, MessageChannelMain } = require("electron");
const debugLogger = require("./debugLogger");

const REQUEST_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 3000;
const WORKER_SCRIPT = path.join(__dirname, "..", "workers", "voiceWorker.js");

/**
 * Voice conversation client for the voice worker. Unlike the ONNX worker it
 * streams events (TTS audio, VAD transitions) besides request replies; a crash
 * rejects what is in flight and the next request spawns a fresh worker.
 */
class VoiceWorkerClient extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.port = null;
    this.pending = new Map();
    this.nextRequestId = 1;
    this.spawnPromise = null;
    this.stopping = false;
    this.killedForTimeout = false;
  }

  get running() {
    return this.child !== null;
  }

  async _spawn() {
    if (this.child) return;
    if (this.spawnPromise) return this.spawnPromise;
    this.spawnPromise = (async () => {
      const env = { ...process.env };
      try {
        env.OPENWHISPR_VOICE_WORKER_LOG = path.join(
          app.getPath("userData"),
          "logs",
          "voice-worker.log"
        );
      } catch {
        // No log path outside a ready app.
      }
      const child = utilityProcess.fork(WORKER_SCRIPT, [], {
        serviceName: "openwhispr-voice",
        stdio: "pipe",
        env,
      });
      const forward = (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/)) {
          if (line) debugLogger.warn("voice worker output", { line });
        }
      };
      child.stderr?.on("data", forward);
      child.stdout?.on("data", forward);
      await new Promise((resolve, reject) => {
        const onSpawn = () => {
          child.removeListener("error", onError);
          resolve();
        };
        const onError = (error) => {
          child.removeListener("spawn", onSpawn);
          reject(error);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
      if (this.stopping) {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
        throw new Error("voice worker stopped during spawn");
      }
      const { port1, port2 } = new MessageChannelMain();
      port1.on("message", (event) => {
        if (port1 !== this.port) return;
        this._onMessage(event.data);
      });
      port1.start();
      child.postMessage("init", [port2]);
      child.on("exit", (code) => this._onExit(child, code));
      this.child = child;
      this.port = port1;
      debugLogger.info("voice worker spawned", { pid: child.pid });
    })();
    try {
      await this.spawnPromise;
    } finally {
      this.spawnPromise = null;
    }
  }

  _onMessage(message) {
    if (message.event) {
      this.emit(message.event, message);
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timeout);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }

  _onExit(child, code) {
    // A worker already detached by a timed-out stop() cannot clobber a newer one.
    if (child !== this.child) return;
    debugLogger.warn("voice worker exited", { code, pending: this.pending.size });
    this.child = null;
    try {
      this.port?.close();
    } catch {
      // Already closed.
    }
    this.port = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      entry.reject(new Error("voice worker exited"));
    }
    this.pending.clear();
    const { killedForTimeout } = this;
    this.killedForTimeout = false;
    this.emit("exit", { code, killedForTimeout });
  }

  async request(method, payload) {
    await this._spawn();
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      if (!this.port) {
        reject(new Error("voice worker exited"));
        return;
      }
      const timeout = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`voice worker timeout: ${method}`));
        // Speech requests run one at a time, so a hung one would block every later reply.
        debugLogger.warn("voice worker request timeout; killing worker", { method });
        this.killedForTimeout = true;
        try {
          this.child?.kill();
        } catch {
          // Already gone.
        }
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timeout });
      try {
        this.port.postMessage({ id, method, payload });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  /** Fire-and-forget message; dropped when the worker is not running. */
  notify(method, payload) {
    if (!this.port) return;
    try {
      this.port.postMessage({ id: 0, method, payload });
    } catch {
      // Worker closed between check and send.
    }
  }

  async stop() {
    if (this.spawnPromise) {
      this.stopping = true;
      try {
        await this.spawnPromise.catch(() => {});
      } finally {
        this.stopping = false;
      }
    }
    if (!this.child) return;
    const child = this.child;
    this.notify("shutdown", {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
        // Detach before resolving so a waiting start() respawns fresh instead of
        // talking to a dying child whose late exit would tear the new call down.
        this._onExit(child, null);
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

module.exports = new VoiceWorkerClient();
module.exports.VoiceWorkerClient = VoiceWorkerClient;
