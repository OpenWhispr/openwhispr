const { execFile } = require("child_process");
const { resolveBundledBinary } = require("./binaryResolver");
const debugLogger = require("./debugLogger");

const COMMAND_TIMEOUT_MS = 3000;
// A failed lookup is retried after this long, so a transient error (a helper
// that timed out or printed nothing usable) does not stick for the session.
const FAILURE_RETRY_MS = 30000;

function runFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        ...options,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

function parseJsonResult(output) {
  const line = String(output || "")
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return null;
  const result = JSON.parse(line);
  if (!result || typeof result.name !== "string" || !result.name.trim()) return null;
  return {
    name: result.name.trim(),
    nativeId: typeof result.id === "string" && result.id ? result.id : undefined,
  };
}

function createSystemDefaultMicrophoneResolver({
  run = runFile,
  resolveBinary = resolveBundledBinary,
  now = Date.now,
} = {}) {
  const platform = process.platform;
  const unavailable = { name: "", platform, source: "unavailable" };
  let cache = null;
  let cachedAt = 0;
  let inflight = null;

  const resolveDarwin = async () => {
    const helper = resolveBinary("macos-mic-listener", "audio");
    if (!helper) return null;
    return parseJsonResult(await run(helper, ["--print-default-input"]));
  };

  const lookup = async () => {
    try {
      const result = await resolveDarwin();
      cache = result ? { ...result, platform, source: "system" } : unavailable;
    } catch (error) {
      debugLogger.debug(
        "Failed to resolve the system default microphone",
        { platform, error: error.message },
        "audio"
      );
      cache = unavailable;
    }
    cachedAt = now();
    return cache;
  };

  // A successful lookup stays valid until a renderer sees a devicechange and
  // asks for a refresh. Every caller shares an in-flight lookup, so all windows
  // use one process and those that wait see the same answer. Dictation's mic
  // open passes wait: false and never sits behind a lookup, including the retry
  // after a failure (#2765). It gets no answer, so it opens Chromium's default
  // device, and the lookup finishes in the background for the next press. The
  // cache isn't offered while a lookup runs: after a devicechange it can still
  // name the previous default.
  return async ({ refresh = false, wait = true } = {}) => {
    if (!inflight) {
      if (!refresh && cache && (cache.source === "system" || now() - cachedAt < FAILURE_RETRY_MS)) {
        return cache;
      }
      inflight = lookup().finally(() => {
        inflight = null;
      });
    }
    return wait ? inflight : unavailable;
  };
}

module.exports = {
  createSystemDefaultMicrophoneResolver,
  parseJsonResult,
  resolveSystemDefaultMicrophone: createSystemDefaultMicrophoneResolver(),
};
