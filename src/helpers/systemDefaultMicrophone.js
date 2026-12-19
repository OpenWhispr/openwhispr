const { execFile } = require("child_process");
const { resolveBundledBinary } = require("./binaryResolver");
const debugLogger = require("./debugLogger");

const COMMAND_TIMEOUT_MS = 3000;
// A failed lookup is retried after this long, so a transient error (a busy
// PowerShell, a helper still extracting) does not stick for the session.
const FAILURE_RETRY_MS = 30000;

function runFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        windowsHide: true,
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

function parseWpctlResult(output) {
  const description = String(output || "").match(
    /^\s*(?:node\.description|device\.description)\s*=\s*"([^"]+)"/m
  )?.[1];
  const name = String(output || "").match(/^\s*node\.name\s*=\s*"([^"]+)"/m)?.[1];
  const label = description || name;
  return label ? { name: label, nativeId: name || undefined } : null;
}

function parsePactlSources(output, defaultSourceName) {
  let sources;
  try {
    sources = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(sources)) return null;
  const source = sources.find((candidate) => candidate?.name === defaultSourceName);
  if (!source) return null;
  const label = source.description || source.properties?.["device.description"] || source.name;
  return label ? { name: label, nativeId: source.name } : null;
}

function createSystemDefaultMicrophoneResolver({
  platform = process.platform,
  run = runFile,
  resolveBinary = resolveBundledBinary,
  now = Date.now,
} = {}) {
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
      let result = null;
      result = await resolveDarwin();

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
  // asks for a refresh: on Windows each lookup is a PowerShell process compiling
  // C# (~2s), far too slow to sit on the hotkey path. Every caller shares an
  // in-flight lookup, so all windows use one process and those that wait see the
  // same answer. Dictation's mic open passes wait: false and never sits behind a
  // lookup, including the retry after a failure (#2765). It gets no answer, so it
  // opens Chromium's default device, and the lookup finishes in the background
  // for the next press. The cache isn't offered while a lookup runs: after a
  // devicechange it can still name the previous default.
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
  parsePactlSources,
  parseWpctlResult,
  resolveSystemDefaultMicrophone: createSystemDefaultMicrophoneResolver(),
};
