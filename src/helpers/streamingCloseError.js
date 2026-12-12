// `networkCode` marks a transport failure that a fresh connection may get past.
// Only the meeting start's retry reads it (meetingConnectionStartup.js); IPC
// results carry it along, and nothing else interprets it, so dictation's error
// copy is unchanged.

const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "TIMEOUT",
  "TimeoutError",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  // A refused upgrade with 502-504, tagged before an enterprise session hides its message.
  "UPSTREAM_UNAVAILABLE",
  // Classified provider errors (ElevenLabs, Sarvam's HTTP refusals).
  "PROVIDER_TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_UNREACHABLE",
]);

// A certificate problem fails every attempt the same way.
const PERMANENT_CAUSES = new Set([
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
]);

const TRANSIENT_STATUSES = new Set([502, 503, 504]);

// ws words these failures and gives them no code. A socket closed while still
// connecting was ended by its dialer (the enterprise transport's connect timer),
// not refused by the server; a client closing its own socket ignores its events.
const WS_HANDSHAKE_TIMEOUT = /^Opening handshake has timed out$/;
const WS_CLOSED_CONNECTING = /^WebSocket was closed before the connection was established$/;
const WS_UPGRADE_REFUSAL = /^Unexpected server response: (\d{3})$/;
// Electron's net.fetch (token requests) reports the Chromium error only in its message.
const TRANSIENT_NET_ERROR =
  /net::ERR_(CONNECTION_(RESET|CLOSED|REFUSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|EMPTY_RESPONSE|HTTP2_PROTOCOL_ERROR|PROXY_CONNECTION_FAILED)\b/;

function connectTimeoutError(message) {
  return Object.assign(new Error(message), { networkCode: "ETIMEDOUT" });
}

// Close code 1006 is never sent on the wire: the connection dropped without a close frame.
// 1012 (Service Restart) and 1013 (Try Again Later) are explicit transient server closes.
function closedBeforeReady(message, code) {
  const error = new Error(message);
  if (code === 1006) error.networkCode = "ECONNRESET";
  else if (code === 1012 || code === 1013) error.networkCode = "UPSTREAM_UNAVAILABLE";
  return error;
}

function classifyTransientNetworkCode(error, depth = 0) {
  if (depth > 4 || !error || typeof error !== "object" || error.fatal) return null;
  if (PERMANENT_CAUSES.has(error.code) || PERMANENT_CAUSES.has(error.cause?.code)) return null;
  if (TRANSIENT_CODES.has(error.networkCode)) return error.networkCode;
  if (TRANSIENT_CODES.has(error.code)) return error.code;
  if (typeof error.code === "string" && error.code) {
    if (
      TRANSIENT_STATUSES.has(error.status) &&
      !/^(POLICY_|DEVICE_POLICY|AUTH_|MEETING_GEMINI_)/.test(error.code)
    )
      return "UPSTREAM_UNAVAILABLE";
    if (error.code === "PROXY_FAILED" || error.code === "NETWORK_ERROR") {
      return classifyTransientNetworkCode(error.cause, depth + 1);
    }
    return null;
  }
  if (error.name === "TimeoutError") return "ETIMEDOUT";
  if (TRANSIENT_CODES.has(error.cause?.code)) return error.cause.code;
  if (TRANSIENT_STATUSES.has(error.status)) return "UPSTREAM_UNAVAILABLE";
  const message = typeof error.message === "string" ? error.message : "";
  if (WS_HANDSHAKE_TIMEOUT.test(message)) return "ETIMEDOUT";
  if (WS_CLOSED_CONNECTING.test(message)) return "ECONNRESET";
  const upgrade = WS_UPGRADE_REFUSAL.exec(message);
  if (upgrade) return TRANSIENT_STATUSES.has(Number(upgrade[1])) ? "UPSTREAM_UNAVAILABLE" : null;
  const netMatch = TRANSIENT_NET_ERROR.exec(message);
  if (netMatch) return netMatch[1].includes("TIMED_OUT") ? "ETIMEDOUT" : "ECONNRESET";
  return null;
}

function tagWebSocketError(error) {
  if (!error || typeof error !== "object" || error.networkCode) return error;
  const networkCode = classifyTransientNetworkCode(error);
  if (networkCode && networkCode !== error.code) error.networkCode = networkCode;
  return error;
}

module.exports = {
  PERMANENT_CAUSES,
  TRANSIENT_CODES,
  TRANSIENT_NET_ERROR,
  TRANSIENT_STATUSES,
  classifyTransientNetworkCode,
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
};
