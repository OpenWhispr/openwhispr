const net = require("node:net");
const { once } = require("node:events");
const { Agent } = require("agent-base");
const { connectThroughHttpProxy } = require("./httpProxyTunnel");
const { runAbortableOperation } = require("./enterpriseProviderErrors");
const debugLogger = require("./debugLogger");

const PROXY_LOOKUP_TIMEOUT_MS = 4000;
const CANDIDATE_TIMEOUT_MS = 4000;
const TIMEOUT_MEMORY_MS = 5 * 60 * 1000;

const DIRECT = "direct:";
// Chromium writes SOCKS4 as plain "SOCKS".
const PROXY_PROTOCOLS = { PROXY: "http:", HTTPS: "https:", SOCKS: "socks4:", SOCKS5: "socks5:" };

const SOCKS5_ERROR_CODES = {
  0x01: "ECONNRESET",
  0x03: "ENETUNREACH",
  0x04: "EHOSTUNREACH",
  0x05: "ECONNREFUSED",
  0x06: "ETIMEDOUT",
};

const lastTimeouts = new Map();
const timedOutRecently = (candidate) =>
  Date.now() - (lastTimeouts.get(candidate) ?? -Infinity) < TIMEOUT_MEMORY_MS;

/** Turns Electron's resolveProxy answer ("PROXY host:port; DIRECT") into URLs to dial in order. */
function parseSystemProxyCandidates(proxyList) {
  const candidates = proxyList.split(";").flatMap((entry) => {
    const [scheme, address] = entry.trim().split(/\s+/);
    if (scheme === "DIRECT") return [DIRECT];
    const protocol = PROXY_PROTOCOLS[scheme];
    return protocol && address ? [`${protocol}//${address}`] : [];
  });
  // These sockets always went out directly before they followed the system proxy, so a
  // proxy they can't use (one that wants a sign-in) must not cut off a network that allows it.
  return candidates.includes(DIRECT) ? candidates : [...candidates, DIRECT];
}

async function lookUpCandidates(resolveProxy, lookupUrl, signal, timeoutMs) {
  try {
    const proxyList = await runAbortableOperation(
      () => resolveProxy(lookupUrl),
      AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    );
    // A candidate that just timed out goes last, so a dead proxy costs its timeout once
    // rather than on every connection.
    return parseSystemProxyCandidates(proxyList).sort(
      (a, b) => timedOutRecently(a) - timedOutRecently(b)
    );
  } catch (error) {
    signal.throwIfAborted();
    debugLogger.warn("System proxy lookup failed; connecting directly", { error: error.message });
    return [DIRECT];
  }
}

const proxyRefusal = (message, code = "PROXY_FAILED") =>
  Object.assign(new Error(message), { code });

async function connectThroughSocks(proxyUrl, { host, port }, signal) {
  const proxy = new URL(proxyUrl);
  const socket = net.connect({
    host: proxy.hostname.replace(/^\[|\]$/g, ""),
    port: Number(proxy.port),
  });
  const closedEarly = () => proxyRefusal("SOCKS proxy closed the connection", "ECONNRESET");
  const onEnd = () => socket.destroy(closedEarly());
  // Not net.connect's own `signal`, which would still act on the socket once TLS wraps it.
  const onAbort = () => socket.destroy(signal.reason);
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  // Errors are read from socket.errored; an unhandled one would end the main process.
  const noop = () => {};
  // The standing "readable" listener matters: the first one added while a partial reply is
  // buffered fires at once, so waiting with once() alone would spin.
  socket.on("end", onEnd).on("error", noop).on("readable", noop);

  // Paused reads leave whatever follows the proxy's reply in the socket for its next owner.
  const readBytes = async (size) => {
    let bytes;
    while ((bytes = socket.read(size)) === null) {
      if (socket.errored) throw socket.errored;
      await once(socket, "readable");
    }
    if (bytes.length < size) throw closedEarly();
    return bytes;
  };

  try {
    const name = Buffer.from(host);
    const portBytes = Buffer.from([port >> 8, port & 0xff]);
    if (proxy.protocol === "socks4:") {
      // SOCKS4a: the invalid address 0.0.0.1 has the proxy resolve the name.
      socket.write(Buffer.from([4, 1, ...portBytes, 0, 0, 0, 1, 0, ...name, 0]));
      const [, status] = await readBytes(8);
      if (status !== 0x5a) throw proxyRefusal(`SOCKS4 proxy refused the connection (${status})`);
    } else {
      socket.write(Buffer.from([5, 1, 0]));
      const [, method] = await readBytes(2);
      if (method !== 0) throw proxyRefusal("SOCKS5 proxy requires authentication");
      socket.write(Buffer.from([5, 1, 0, 3, name.length, ...name, ...portBytes]));
      const [, status, , addressType] = await readBytes(4);
      if (status !== 0)
        throw proxyRefusal(
          `SOCKS5 proxy refused the connection (${status})`,
          SOCKS5_ERROR_CODES[status]
        );
      const addressLength =
        addressType === 3 ? (await readBytes(1))[0] : addressType === 4 ? 16 : 4;
      await readBytes(addressLength + 2);
    }
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  socket.off("end", onEnd).off("readable", noop);
  return socket;
}

async function untilEvent(socket, event, signal) {
  const destroy = () => socket.destroy(signal.reason);
  if (signal.aborted) destroy();
  signal.addEventListener("abort", destroy, { once: true });
  try {
    await once(socket, event);
  } finally {
    signal.removeEventListener("abort", destroy);
  }
}

/** Resolves once connected (after TLS on wss:), so a later failure can't hide a working fallback. */
async function dialCandidate(candidate, req, options, signal) {
  const secure = options.secureEndpoint;
  let socket;
  if (candidate === DIRECT) {
    // ws's own connector: the same connection it makes without an agent.
    socket = options.createConnection(options);
  } else if (candidate.startsWith("socks")) {
    socket = await connectThroughSocks(candidate, options, signal);
    if (secure) socket = options.createConnection({ ...options, socket });
  } else {
    socket = await connectThroughHttpProxy(req, candidate, { ...options, signal });
  }
  if (secure) await untilEvent(socket, "secureConnect", signal);
  else if (socket.connecting) await untilEvent(socket, "connect", signal);
  return socket;
}

function createSystemProxyAgent(
  targetUrl,
  {
    resolveProxy,
    lookupTimeoutMs = PROXY_LOOKUP_TIMEOUT_MS,
    candidateTimeoutMs = CANDIDATE_TIMEOUT_MS,
  }
) {
  // PAC scripts never see the keys and tokens some providers take in the query.
  const lookupUrl = new URL(targetUrl);
  lookupUrl.protocol = lookupUrl.protocol === "ws:" ? "http:" : "https:";
  lookupUrl.search = "";

  const agent = new Agent();
  agent.connect = async (req, options) => {
    const dial = new AbortController();
    const abortDial = () => dial.abort(new DOMException("Aborted", "AbortError"));
    if (req.destroyed) abortDial();
    req.once("abort", abortDial).once("close", abortDial);
    try {
      const candidates = await lookUpCandidates(
        resolveProxy,
        lookupUrl.href,
        dial.signal,
        lookupTimeoutMs
      );
      let firstError;
      for (const [index, candidate] of candidates.entries()) {
        const attempt = new AbortController();
        const hasFallback = index < candidates.length - 1;
        // Cleared once connected: the signal lives as long as the socket.
        const timer =
          hasFallback &&
          setTimeout(() => {
            lastTimeouts.set(candidate, Date.now());
            attempt.abort(Object.assign(new Error("Connection timed out"), { code: "ETIMEDOUT" }));
          }, candidateTimeoutMs);
        try {
          const signal = AbortSignal.any([attempt.signal, dial.signal]);
          const socket = await dialCandidate(candidate, req, options, signal);
          lastTimeouts.delete(candidate);
          debugLogger.debug("WebSocket connected", {
            host: options.host,
            via: candidate.split(":")[0],
          });
          return socket;
        } catch (error) {
          dial.signal.throwIfAborted();
          const cause = attempt.signal.aborted ? attempt.signal.reason : error;
          attempt.abort(cause);
          // Later candidates only stand in for the first, so its failure is the one to report.
          firstError ??= cause;
          debugLogger.debug("WebSocket connection attempt failed", {
            host: options.host,
            via: candidate.split(":")[0],
            error: cause.message,
          });
        } finally {
          clearTimeout(timer);
        }
      }
      if (firstError.code === "PROXY_FAILED")
        Object.assign(firstError, { messageKey: "providerErrors.proxyFailed", messageParams: {} });
      throw firstError;
    } finally {
      req.off("abort", abortDial).off("close", abortDial);
    }
  };
  return agent;
}

/** WebSocket options that follow the system proxy, as Electron's own network stack does. */
function withSystemProxyAgent(targetUrl, options) {
  let session;
  try {
    ({ session } = require("electron"));
  } catch {
    // Tests under plain Node may have no Electron binary.
  }
  if (!session) return options;
  return {
    ...options,
    agent: createSystemProxyAgent(targetUrl, {
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    }),
  };
}

module.exports = { createSystemProxyAgent, parseSystemProxyCandidates, withSystemProxyAgent };
