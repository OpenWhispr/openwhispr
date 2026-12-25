const { spawn } = require("child_process");
const EventEmitter = require("events");
const { resolveDesktopPlatform } = require("./keys");
const { execBinaryJson, resolvePackagedBinary } = require("./nativeBinary");

const PROTOCOL_VERSION = "desktop-agent-v1";
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const STOP_EOF_GRACE_MS = 600;
const MAX_CRASH_RESTARTS = 3;
const CRASH_WINDOW_MS = 30_000;
const SIDECAR_NAME = "desktopAgent";

function defaultPidTracker() {
  try {
    const sidecarPidFile = require("../sidecarPidFile");
    return {
      write: (pid) => sidecarPidFile.write(SIDECAR_NAME, pid),
      clear: () => sidecarPidFile.clear(SIDECAR_NAME),
    };
  } catch {
    return {
      write: () => {},
      clear: () => {},
    };
  }
}

function binaryNameForPlatform(platform) {
  const resolved = resolveDesktopPlatform(platform);
  if (resolved === "macos") return "macos-desktop-agent";
  if (resolved === "windows") return "windows-desktop-agent.exe";
  return "linux-desktop-agent";
}

function requiredNodePlatformForAgent(platform) {
  const resolved = resolveDesktopPlatform(platform);
  if (resolved === "macos") return "darwin";
  if (resolved === "windows") return "win32";
  return "linux";
}

function resolveDesktopAgentBinary(platform) {
  return resolvePackagedBinary(
    binaryNameForPlatform(platform),
    requiredNodePlatformForAgent(platform)
  );
}

function execOneShotJson(binaryPath, args, timeoutMs = 5000) {
  return execBinaryJson(binaryPath, args, {
    timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    timeoutCode: "timeout",
    failCode: "exec_failed",
    invalidOutputCode: "invalid_json_output",
  });
}

/**
 * Persistent NDJSON stdio client for `macos-desktop-agent` and `windows-desktop-agent.exe`.
 * Both native daemons speak the identical `desktop-agent-v1` JSON-lines protocol and exit
 * within 50 ms on stdin EOF.
 */
class DesktopAgentClient extends EventEmitter {
  constructor({
    platform,
    binaryPath = undefined,
    spawnProcess = spawn,
    pidTracker = null,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    now = () => Date.now(),
  } = {}) {
    super();
    this.platform = resolveDesktopPlatform(platform);
    this.binaryPath =
      binaryPath === undefined ? resolveDesktopAgentBinary(this.platform) : binaryPath;
    this.spawnProcess = spawnProcess;
    this.pidTracker = pidTracker || defaultPidTracker();
    this.requestTimeoutMs = requestTimeoutMs;
    this.now = now;

    this._child = null;
    this._stdoutBuffer = "";
    this._nextReqId = 1;
    this._pending = new Map();
    this._desiredConfig = null;
    this._running = false;
    this._stopping = false;
    this._readyPromise = null;
    this._crashTimestamps = [];
    this.capabilities = null;
  }

  isAvailable() {
    return Boolean(this.binaryPath);
  }

  get isRunning() {
    return Boolean(this._running && this._child);
  }

  async probeCapabilities() {
    if (!this.binaryPath) {
      return { ok: false, available: false, reason: "binary_missing" };
    }
    const res = await execOneShotJson(this.binaryPath, ["--capabilities"]);
    if (res?.protocol === PROTOCOL_VERSION) {
      return { ok: true, available: true, capabilities: res };
    }
    return { ok: false, available: false, reason: res?.error || "protocol_mismatch" };
  }

  async runSelfTest() {
    if (!this.binaryPath) {
      return { ok: false, reason: "binary_missing" };
    }
    return execOneShotJson(this.binaryPath, ["--selftest"], 10_000);
  }

  async start(initialConfig = null) {
    if (initialConfig) {
      this._desiredConfig = { ...initialConfig };
    }
    if (this._running && this._child) {
      if (initialConfig) {
        const configured = await this.configure(this._desiredConfig);
        if (!configured.ok) return configured;
      }
      return { ok: true, capabilities: this.capabilities };
    }
    if (!this.binaryPath) {
      return { ok: false, reason: "binary_missing" };
    }

    this._stopping = false;
    const handshake = this._spawnDaemon();
    const child = this._child;
    const readyRes = await handshake;
    if (!readyRes.ok) return readyRes;
    if (!child || child !== this._child) return { ok: false, reason: "stopped" };

    if (this._desiredConfig) {
      const cfgRes = await this.configure(this._desiredConfig);
      if (!cfgRes?.ok) return cfgRes;
    }
    return { ok: true, capabilities: this.capabilities };
  }

  _spawnDaemon() {
    if (this._readyPromise) return this._readyPromise;

    const ready = new Promise((resolve) => {
      let child;
      try {
        child = this.spawnProcess(
          this.binaryPath,
          ["--daemon", "--parent-pid", String(process.pid)],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          }
        );
      } catch (err) {
        this._readyPromise = null;
        resolve({ ok: false, reason: "spawn_failed", message: err.message });
        return;
      }

      this._child = child;
      this._stdoutBuffer = "";
      if (child.pid) {
        this.pidTracker.write(child.pid);
      }

      let settledReady = false;
      const readyTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          this._readyPromise = null;
          this._cleanupChildState(child, "handshake_timeout");
          this._terminateChild(child);
          resolve({ ok: false, reason: "handshake_timeout" });
        }
      }, this.requestTimeoutMs);
      readyTimer.unref?.();

      const completeHandshake = (payload) => {
        if (settledReady) return;
        settledReady = true;
        clearTimeout(readyTimer);
        this._cancelHandshake = null;
        this._readyPromise = null;
        if (payload.ok) {
          this._running = true;
          this.capabilities = payload.hello;
          this.emit("ready", payload.hello);
          resolve({ ok: true, capabilities: payload.hello });
        } else {
          resolve(payload);
        }
      };

      this._cancelHandshake = () => completeHandshake({ ok: false, reason: "stopped" });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        if (this._child !== child) return;
        this._stdoutBuffer += chunk;
        let idx = this._stdoutBuffer.indexOf("\n");
        while (idx !== -1) {
          const rawLine = this._stdoutBuffer.slice(0, idx).trim();
          this._stdoutBuffer = this._stdoutBuffer.slice(idx + 1);
          if (rawLine) {
            this._handleDaemonLine(rawLine, completeHandshake);
          }
          idx = this._stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => {
        if (this._child !== child) return;
        const msg = chunk.trim();
        if (msg) this.emit("stderr", msg);
      });

      child.once("error", (err) => {
        if (this._child !== child) return;
        const wasRunning = this._running;
        this._cleanupChildState(child, `spawn_error: ${err.message}`);
        if (wasRunning) this.emit("exit", { reason: "daemon_error" });
        completeHandshake({ ok: false, reason: "spawn_failed", message: err.message });
      });

      child.once("close", (code, signal) => {
        if (this._child !== child) return;
        const trailing = this._stdoutBuffer.trim();
        if (trailing) {
          this._handleDaemonLine(trailing, completeHandshake);
        }
        const wasRunning = this._running;
        this._cleanupChildState(child, `daemon_exited (${code ?? signal ?? "closed"})`);
        completeHandshake({
          ok: false,
          reason: "exited_before_ready",
          code,
          signal,
        });
        this.emit("exit", { code, signal });

        if (wasRunning && !this._stopping) {
          this._maybeRestartAfterCrash();
        }
      });
    });

    if (this._child) this._readyPromise = ready;
    return ready;
  }

  _handleDaemonLine(rawLine, completeHandshake) {
    let msg;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      this.emit("protocol_warning", { reason: "invalid_json", rawLine: rawLine.slice(0, 200) });
      return;
    }

    if (!msg || typeof msg !== "object") return;

    if (msg.type === "hello") {
      if (msg.protocol !== PROTOCOL_VERSION) {
        const badChild = this._child;
        this._terminateChild(badChild);
        this._cleanupChildState(badChild, "protocol_mismatch");
        completeHandshake({ ok: false, reason: "protocol_mismatch", protocol: msg.protocol });
        return;
      }
      completeHandshake({ ok: true, hello: msg });
      return;
    }

    if (msg.reqId !== undefined && this._pending.has(msg.reqId)) {
      const pending = this._pending.get(msg.reqId);
      this._pending.delete(msg.reqId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    switch (msg.type) {
      case "frame":
        this.emit("frame", msg);
        break;
      case "frames_held":
        this.emit("frames_held", msg);
        break;
      case "elements":
        this.emit("elements", msg);
        break;
      case "user_event":
        this.emit("user_event", msg);
        break;
      case "status":
        this.emit("status", msg);
        break;
      case "error":
        this.emit("daemon_error", msg);
        break;
      default:
        this.emit("message", msg);
        break;
    }
  }

  _cleanupChildState(child, rejectReason) {
    if (this._child !== child) return;
    this._child = null;
    this._cancelHandshake = null;
    this._running = false;
    this._stdoutBuffer = "";
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.pidTracker.clear();
    } else {
      child.once("close", () => {
        if (!this._child) this.pidTracker.clear();
      });
    }

    for (const [, pending] of this._pending.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, reason: rejectReason });
    }
    this._pending.clear();
  }

  _terminateChild(child) {
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore closed pipe
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
    }, STOP_EOF_GRACE_MS);
    killTimer.unref?.();
  }

  _maybeRestartAfterCrash() {
    const currentNow = this.now();
    this._crashTimestamps = this._crashTimestamps.filter((t) => currentNow - t <= CRASH_WINDOW_MS);
    if (this._crashTimestamps.length >= MAX_CRASH_RESTARTS) {
      this.emit("restart_exhausted", { crashes: this._crashTimestamps.length });
      return;
    }
    this._crashTimestamps.push(currentNow);
    const backoffMs = 150 * this._crashTimestamps.length;
    const timer = setTimeout(() => {
      if (this._stopping || this._running) return;
      this.start(this._desiredConfig).catch(() => {});
    }, backoffMs);
    timer.unref?.();
  }

  request(type, payload = {}, timeoutMs = this.requestTimeoutMs) {
    if (!this._child || !this._running || !this._child.stdin?.writable) {
      return Promise.resolve({ ok: false, reason: "daemon_not_running" });
    }

    const reqId = `r${(this._nextReqId += 1)}`;
    const envelope = JSON.stringify({ ...payload, type, reqId });

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this._pending.has(reqId)) {
          this._pending.delete(reqId);
          resolve({ ok: false, reason: "request_timeout", type });
        }
      }, timeoutMs);
      timer.unref?.();

      this._pending.set(reqId, { resolve, timer });
      try {
        this._child.stdin.write(`${envelope}\n`);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(reqId);
        resolve({ ok: false, reason: "stdin_write_failed", message: err.message });
      }
    });
  }

  async configure(config = {}) {
    this._desiredConfig = { ...(this._desiredConfig || {}), ...config };
    if (!this.isRunning) {
      return { ok: true, deferred: true };
    }
    return this.request("configure", { config: this._desiredConfig });
  }

  snapshot(options = {}) {
    return this.request("snapshot", options);
  }

  collectElements(options = {}) {
    return this.request("collect_elements", options);
  }

  async executeStep(payload = {}, timeoutMs) {
    // Windows paces injected keys at 15 ms per character. Leave room for timer
    // granularity and submission, even for the longest accepted type step.
    const chars =
      this.platform === "windows" && payload.step?.type === "type"
        ? (payload.step.text?.length ?? 0)
        : 0;
    const child = this._child;
    const reply = await this.request("execute_step", payload, timeoutMs ?? 12_000 + 32 * chars);
    if (reply.reason === "request_timeout" && child && child === this._child) {
      await this.abortExecution("request_timeout");
    }
    return reply;
  }

  async abortExecution(reason = "aborted") {
    if (!this.isRunning) return { ok: true, skipped: true };
    const child = this._child;
    const result = await this.request("abort_execution", { reason }, 1500);
    if (!result.ok && child === this._child) {
      // An unacknowledged interruption must not leave a worker typing while
      // the next turn starts. Invalidate observations before waiting for EOF.
      const stopping = this.stop();
      this.emit("exit", { reason: "abort_failed" });
      await stopping;
    }
    return result;
  }

  async stop() {
    this._stopping = true;
    this._desiredConfig = null;
    const child = this._child;
    if (!child) {
      this._running = false;
      this.pidTracker.clear();
      return { ok: true };
    }

    // Detach before waiting for EOF. A late hello, frame or close belongs to this
    // process only, even if the window is immediately reopened.
    this._cancelHandshake?.();
    this._cleanupChildState(child, "stopped");
    await new Promise((resolve) => {
      let done = false;
      let forceTimer;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(forceTimer);
          resolve();
        }
      };
      child.once("close", finish);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (done) return;
      forceTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        finish();
      }, STOP_EOF_GRACE_MS);
      forceTimer.unref?.();
    });

    return { ok: true };
  }
}

module.exports = {
  PROTOCOL_VERSION,
  SIDECAR_NAME,
  binaryNameForPlatform,
  resolveDesktopAgentBinary,
  DesktopAgentClient,
};
