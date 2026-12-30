const { spawn } = require("child_process");
const { app } = require("electron");
const { resolveBundledBinary } = require("./binaryResolver");
const debugLogger = require("./debugLogger");
const { isSavingBeforeQuit } = require("./quitSave");
const { isValidWindowInputRegion } = require("./windowInputRegion");

const APPLY_TIMEOUT_MS = 1000;

function createLinuxWindowInputRegion(win) {
  let child = null;
  let failure = null;
  let buffer = "";
  const pending = [];
  let finishStopping;
  const stopped = new Promise((resolve) => {
    finishStopping = resolve;
  });

  const finish = () => {
    for (const request of pending.splice(0)) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    app.removeListener("before-quit", onQuit);
    win.removeListener("closed", onClose);
    finishStopping();
  };
  const stop = (error = new Error("Input region writer stopped")) => {
    if (failure) return;
    failure = error;
    if (child) child.kill("SIGKILL");
    else finish();
  };
  const onClose = () => stop();
  const onQuit = () => {
    if (!isSavingBeforeQuit()) stop();
  };
  const fail = (error) => {
    if (failure) return;
    debugLogger.warn("Linux input region helper unavailable", { error: error.message });
    stop(error);
  };

  const start = () => {
    const binary = resolveBundledBinary("linux-fast-paste", "linux-input-region");
    if (!binary) throw new Error("Linux input region helper not found");
    const windowId = win.getNativeWindowHandle().readUInt32LE();
    if (!windowId) throw new Error("X11 window handle unavailable");
    child = spawn(
      binary,
      ["--capabilities", "--input-region-server", "--window", String(windowId)],
      {
        stdio: ["pipe", "pipe", "ignore"],
      }
    );
    child.on("error", fail);
    child.on("close", () => {
      if (!failure) fail(new Error("Linux input region helper exited"));
      finish();
    });
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (failure) return;
      buffer += chunk;
      if (buffer.length > 1024) return fail(new Error("Invalid input region response"));
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line !== "OK" || !pending.length)
          return fail(new Error("Invalid input region response"));
        const request = pending.shift();
        clearTimeout(request.timer);
        request.resolve();
      }
    });
  };

  const rejectWithFailure = () =>
    stopped.then(() => {
      throw failure;
    });

  const send = (line) => {
    if (failure) return rejectWithFailure();
    return new Promise((resolve, reject) => {
      pending.push({
        resolve,
        reject,
        timer: setTimeout(
          () => fail(new Error("Linux input region helper timed out")),
          APPLY_TIMEOUT_MS
        ),
      });
      try {
        if (!child) start();
        child.stdin.write(line);
      } catch (error) {
        fail(error);
      }
    });
  };

  const set = (region) => {
    let line = "full\n";
    if (region !== null) {
      if (!isValidWindowInputRegion(region)) {
        fail(new Error("Invalid input region"));
        return rejectWithFailure();
      }
      const { viewportWidth, viewportHeight, x, y, width, height } = region;
      line = `${[viewportWidth, viewportHeight, x, y, width, height].join(" ")}\n`;
    }
    return send(line);
  };

  const focus = () => send("focus\n");

  app.on("before-quit", onQuit);
  win.once("closed", onClose);
  return { set, focus, stop };
}

module.exports = { createLinuxWindowInputRegion };
