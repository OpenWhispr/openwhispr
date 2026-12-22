const net = require("node:net");
const tls = require("node:tls");
const { Agent } = require("agent-base");
const { HttpsProxyAgent } = require("https-proxy-agent");
const { trustedRoots } = require("./enterpriseAudioTransport");
const debugLogger = require("./debugLogger");

const PROXY_RESOLVE_TIMEOUT_MS = 5000;
const CANDIDATE_DIAL_TIMEOUT_MS = 5000;
const DEFAULT_SOCKS_PORT = 1080;

const SOCKS5_ERROR_CODES = {
  0x01: "ECONNRESET",
  0x03: "ENETUNREACH",
  0x04: "EHOSTUNREACH",
  0x05: "ECONNREFUSED",
  0x06: "ETIMEDOUT",
};

let defaultSecureContext;
function getDefaultSecureContext() {
  defaultSecureContext ??= tls.createSecureContext({ ca: trustedRoots() });
  return defaultSecureContext;
}

function stripIpv6Brackets(host) {
  return host.replace(/^\[|\]$/g, "");
}

function isLoopbackHost(hostname) {
  const host = stripIpv6Brackets(String(hostname || "")).toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "127.0.0.1" ||
    host.startsWith("127.")
  );
}

/**
 * Parses an Electron/PAC resolveProxy string (e.g. "PROXY 127.0.0.1:3213; DIRECT"
 * or "SOCKS5 127.0.0.1:3214") into an ordered list of dial candidates.
 */
function parseSystemProxyCandidates(pacResult) {
  if (typeof pacResult !== "string" || !pacResult.trim()) {
    return [{ type: "direct" }];
  }
  const candidates = [];
  for (const raw of pacResult.split(";")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.toUpperCase() === "DIRECT") {
      candidates.push({ type: "direct" });
      continue;
    }
    const match = /^(PROXY|HTTPS|SOCKS5|SOCKS)\s+([^\s/?#]+)$/i.exec(entry);
    if (!match) continue;
    const scheme = match[1].toUpperCase();
    const hostPort = match[2];
    if (scheme === "PROXY" || scheme === "HTTPS") {
      const proto = scheme === "HTTPS" ? "https" : "http";
      try {
        const parsed = new URL(`${proto}://${hostPort}`);
        if (
          !parsed.hostname ||
          parsed.username ||
          parsed.password ||
          parsed.pathname !== "/" ||
          parsed.search ||
          parsed.hash ||
          parsed.port === "0"
        ) {
          continue;
        }
        candidates.push({ type: proto, url: parsed.href });
      } catch {
        continue;
      }
    } else if (scheme === "SOCKS" || scheme === "SOCKS5") {
      try {
        const parsed = new URL(`socks5://${hostPort}`);
        if (
          !parsed.hostname ||
          parsed.username ||
          parsed.password ||
          parsed.pathname !== "" ||
          parsed.search ||
          parsed.hash ||
          parsed.port === "0"
        ) {
          continue;
        }
        const port = parsed.port ? Number(parsed.port) : DEFAULT_SOCKS_PORT;
        if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
        candidates.push({
          type: "socks5",
          host: stripIpv6Brackets(parsed.hostname),
          port,
        });
      } catch {
        continue;
      }
    }
  }
  return candidates.length > 0 ? candidates : [{ type: "direct" }];
}

function encodeIpv6Bytes(ip) {
  const halves = ip.split("::");
  if (halves.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);
  const expand = (part) => {
    if (!part) return [];
    const tokens = part.split(":");
    const words = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const octets = token.split(".").map(Number);
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        words.push(parseInt(token, 16));
      }
    }
    return words;
  };
  const left = expand(halves[0]);
  const right = halves.length === 2 ? expand(halves[1]) : [];
  const zeros = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (zeros < 0 || left.length + zeros + right.length !== 8) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }
  const words = [...left, ...Array(zeros).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(words[i], i * 2);
  return buf;
}

function buildSocks5ConnectPacket(targetHost, targetPort) {
  let atyp;
  let addrBuf;
  if (net.isIPv4(targetHost)) {
    atyp = 0x01;
    addrBuf = Buffer.from(targetHost.split(".").map(Number));
  } else if (net.isIPv6(targetHost)) {
    atyp = 0x04;
    addrBuf = encodeIpv6Bytes(targetHost);
  } else {
    const domain = Buffer.from(targetHost, "utf8");
    if (domain.length > 255) throw new Error("SOCKS5 target hostname exceeds 255 bytes");
    atyp = 0x03;
    addrBuf = Buffer.concat([Buffer.from([domain.length]), domain]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf]);
}

function guardSocketHandoff(req, outSocket, resumeOnAttach) {
  let earlyError = null;
  const captureEarlyError = (err) => {
    earlyError = err;
  };
  outSocket.once("error", captureEarlyError);
  req?.once?.("socket", (attached) => {
    outSocket.removeListener("error", captureEarlyError);
    if (attached !== outSocket) return;
    if (earlyError) {
      outSocket.destroy(earlyError);
    } else if (resumeOnAttach) {
      outSocket.resume();
    }
  });
}

function connectViaSocks5({
  req,
  proxyHost,
  proxyPort,
  targetHost,
  targetPort,
  secure,
  tlsOptions,
  signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }

    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    let settled = false;

    const cleanup = () => {
      socket.removeListener("connect", onConnect);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const succeed = (remainder) => {
      if (settled) return;
      settled = true;
      // Pause before detaching onData so unshifted remainder bytes and early
      // upstream packets stay buffered until http.ClientRequest attaches.
      socket.pause();
      cleanup();
      if (remainder.length > 0) socket.unshift(remainder);
      try {
        const outSocket = secure ? tls.connect({ socket, ...tlsOptions }) : socket;
        guardSocketHandoff(req, outSocket, !secure);
        resolve(outSocket);
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    };

    const onAbort = () => fail(signal.reason || new DOMException("Aborted", "AbortError"));
    const onError = (error) => fail(error);
    const onClose = () =>
      fail(
        Object.assign(new Error("SOCKS5 proxy closed connection during handshake"), {
          code: "ECONNRESET",
        })
      );

    const onConnect = () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    };

    const onData = (chunk) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;

      if (stage === "greeting") {
        if (buffer.length < 2) return;
        const ver = buffer[0];
        const method = buffer[1];
        buffer = buffer.subarray(2);
        if (ver !== 0x05) {
          fail(new Error(`Unexpected SOCKS version: ${ver}`));
          return;
        }
        if (method !== 0x00) {
          fail(new Error(`SOCKS5 proxy requires unsupported authentication (method ${method})`));
          return;
        }
        stage = "reply";
        try {
          socket.write(buildSocks5ConnectPacket(targetHost, targetPort));
        } catch (err) {
          fail(err);
          return;
        }
      }

      if (stage === "reply") {
        if (buffer.length < 4) return;
        const ver = buffer[0];
        const rep = buffer[1];
        const atyp = buffer[3];
        if (ver !== 0x05) {
          fail(new Error(`Unexpected SOCKS5 reply version: ${ver}`));
          return;
        }
        if (rep !== 0x00) {
          const code = SOCKS5_ERROR_CODES[rep];
          fail(
            Object.assign(new Error(`SOCKS5 proxy CONNECT failed (reply code ${rep})`), {
              ...(code ? { code } : {}),
            })
          );
          return;
        }
        let needed;
        if (atyp === 0x01) {
          needed = 4 + 4 + 2;
        } else if (atyp === 0x04) {
          needed = 4 + 16 + 2;
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          needed = 4 + 1 + buffer[4] + 2;
        } else {
          fail(new Error(`Unsupported SOCKS5 reply address type: ${atyp}`));
          return;
        }
        if (buffer.length < needed) return;
        succeed(buffer.subarray(needed));
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("connect", onConnect);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function defaultResolveProxy() {
  try {
    const { session } = require("electron");
    if (typeof session?.defaultSession?.resolveProxy === "function") {
      return (url) => session.defaultSession.resolveProxy(url);
    }
  } catch {
    // Non-Electron runtime (e.g. unit tests).
  }
  return null;
}

async function resolveProxyWithTimeout(resolveProxy, lookupUrl, timeoutMs, signal) {
  let timer;
  let onAbort;
  try {
    return await Promise.race([
      Promise.resolve().then(() => resolveProxy(lookupUrl)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("DIRECT"), timeoutMs);
        timer.unref?.();
      }),
      ...(signal
        ? [
            new Promise((_resolve, reject) => {
              if (signal.aborted) {
                reject(signal.reason || new DOMException("Aborted", "AbortError"));
                return;
              }
              onAbort = () => reject(signal.reason || new DOMException("Aborted", "AbortError"));
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]
        : []),
    ]);
  } catch (error) {
    if (signal?.aborted) throw error;
    debugLogger.warn("WebSocket resolveProxy failed; falling back to DIRECT", {
      error: error?.message || String(error),
    });
    return "DIRECT";
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Returns an Agent that routes a WebSocket connection through Electron's resolved
 * OS/VPN system proxy (HTTP/HTTPS CONNECT or SOCKS5), or undefined when running
 * outside Electron or targeting a loopback address.
 */
function createSystemProxyAgent(targetUrl, deps = {}) {
  let parsedUrl;
  try {
    parsedUrl = targetUrl instanceof URL ? new URL(targetUrl.href) : new URL(String(targetUrl));
  } catch {
    return undefined;
  }

  if (!["ws:", "wss:", "http:", "https:"].includes(parsedUrl.protocol)) {
    return undefined;
  }

  const resolveProxy = deps.resolveProxy || defaultResolveProxy();
  if (!resolveProxy) return undefined;

  if (!deps.resolveProxy && isLoopbackHost(parsedUrl.hostname)) {
    return undefined;
  }

  const defaultSecure = parsedUrl.protocol === "wss:" || parsedUrl.protocol === "https:";
  const defaultHost = stripIpv6Brackets(parsedUrl.hostname);
  const defaultPort = Number(parsedUrl.port) || (defaultSecure ? 443 : 80);
  const resolveTimeoutMs = deps.timeoutMs ?? PROXY_RESOLVE_TIMEOUT_MS;
  const candidateTimeoutMs = deps.candidateTimeoutMs ?? CANDIDATE_DIAL_TIMEOUT_MS;

  const agent = new Agent();
  agent.connect = async (req, options = {}) => {
    if (req?.aborted || req?.destroyed) {
      throw new DOMException("Aborted", "AbortError");
    }

    const dialController = new AbortController();
    const onReqAbort = () => dialController.abort(new DOMException("Aborted", "AbortError"));
    req?.once?.("abort", onReqAbort);
    req?.once?.("close", onReqAbort);
    req?.once?.("error", onReqAbort);

    try {
      const secure = options.secureEndpoint ?? defaultSecure;
      const targetHost = stripIpv6Brackets(String(options.host || defaultHost));
      const targetPort = Number(options.port) || defaultPort;
      // Strip query/hash before resolveProxy so URL-borne API keys or tokens
      // never reach OS/corporate PAC scripts.
      const hostForUrl = net.isIPv6(targetHost) ? `[${targetHost}]` : targetHost;
      const defaultPortForScheme = secure ? 443 : 80;
      const portSuffix = targetPort === defaultPortForScheme ? "" : `:${targetPort}`;
      const proxyLookupUrl = `${secure ? "https" : "http"}://${hostForUrl}${portSuffix}${parsedUrl.pathname || "/"}`;

      const pacResult = await resolveProxyWithTimeout(
        resolveProxy,
        proxyLookupUrl,
        resolveTimeoutMs,
        dialController.signal
      );
      dialController.signal.throwIfAborted();

      const candidates = parseSystemProxyCandidates(pacResult);
      const rejectUnauthorized = options.rejectUnauthorized !== false;
      const useCachedContext = !options.ca && !options.secureContext;
      const tlsTrust = useCachedContext
        ? { secureContext: getDefaultSecureContext() }
        : options.secureContext
          ? { secureContext: options.secureContext }
          : { ca: trustedRoots(options.ca) };
      const targetIdentity = {
        ...(net.isIP(targetHost) ? {} : { servername: targetHost }),
        ...(rejectUnauthorized
          ? { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert) }
          : {}),
      };

      const hasProxyCandidate = candidates.some((c) => c.type !== "direct");
      if (hasProxyCandidate) {
        debugLogger.debug("WebSocket routing via system proxy", {
          host: targetHost,
          candidates: candidates.map((c) => c.type),
        });
      }

      let lastError;
      for (let i = 0; i < candidates.length; i++) {
        dialController.signal.throwIfAborted();
        const candidate = candidates[i];
        const hasFallback = i + 1 < candidates.length;
        const attempt = new AbortController();
        const attemptSignals = [attempt.signal, dialController.signal];
        if (hasFallback && candidate.type !== "direct" && candidateTimeoutMs > 0) {
          attemptSignals.push(AbortSignal.timeout(candidateTimeoutMs));
        }
        const attemptSignal = AbortSignal.any(attemptSignals);

        try {
          if (candidate.type === "direct") {
            return secure
              ? tls.connect({
                  ...options,
                  host: targetHost,
                  port: targetPort,
                  ...targetIdentity,
                  ...tlsTrust,
                  rejectUnauthorized,
                })
              : net.connect({ ...options, host: targetHost, port: targetPort });
          }

          if (candidate.type === "http" || candidate.type === "https") {
            const proxyAgent = new HttpsProxyAgent(candidate.url, {
              ...tlsTrust,
              signal: attemptSignal,
              rejectUnauthorized,
            });
            proxyAgent.once("proxyConnect", ({ statusCode }) => {
              if (statusCode !== 200) {
                throw Object.assign(new Error(`System proxy CONNECT failed (${statusCode})`), {
                  code: "PROXY_FAILED",
                  status: statusCode,
                });
              }
            });
            return await proxyAgent.connect(req, {
              ...options,
              host: targetHost,
              port: targetPort,
              secureEndpoint: secure,
              ...(secure ? targetIdentity : {}),
              ...tlsTrust,
              signal: attemptSignal,
              rejectUnauthorized,
            });
          }

          if (candidate.type === "socks5") {
            return await connectViaSocks5({
              req,
              proxyHost: candidate.host,
              proxyPort: candidate.port,
              targetHost,
              targetPort,
              secure,
              tlsOptions: { ...targetIdentity, ...tlsTrust, rejectUnauthorized },
              signal: attemptSignal,
            });
          }
        } catch (error) {
          attempt.abort(error);
          if (dialController.signal.aborted) throw error;
          lastError = error;
          debugLogger.debug("System proxy WebSocket candidate failed", {
            host: targetHost,
            candidate: candidate.type,
            error: error?.message || String(error),
          });
        }
      }
      throw lastError || new Error("WebSocket system proxy connection failed");
    } finally {
      req?.removeListener?.("abort", onReqAbort);
      req?.removeListener?.("close", onReqAbort);
      req?.removeListener?.("error", onReqAbort);
    }
  };

  return agent;
}

/**
 * Merges a system-proxy agent into WebSocket options unless an explicit agent
 * is already provided or no system proxy resolver is available.
 */
function withSystemProxyAgent(targetUrl, options, deps) {
  if (options?.agent) return options;
  const agent = createSystemProxyAgent(targetUrl, deps);
  if (!agent) return options;
  return { ...(options || {}), agent };
}

module.exports = {
  createSystemProxyAgent,
  parseSystemProxyCandidates,
  withSystemProxyAgent,
};
