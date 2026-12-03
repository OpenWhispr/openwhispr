// `networkCode` marks a transport failure that a fresh connection may get past.
// Only the meeting start's retry reads it (meetingConnectionStartup.js); IPC
// results carry it along, and nothing else interprets it, so dictation's error
// copy is unchanged.

// Close code 1006 is never sent on the wire: the connection dropped without a close frame.
function closedBeforeReady(message, code) {
  const error = new Error(message);
  if (code === 1006) error.networkCode = "ECONNRESET";
  return error;
}

// ws words these failures and gives them no code. A socket closed while still
// connecting was ended by its dialer (the enterprise transport's connect timer),
// not refused by the server; a client closing its own socket ignores its events.
const WS_HANDSHAKE_TIMEOUT = /^Opening handshake has timed out$/;
const WS_CLOSED_CONNECTING = /^WebSocket was closed before the connection was established$/;
const WS_UPSTREAM_UNAVAILABLE = /^Unexpected server response: 50[234]$/;

function tagWebSocketError(error) {
  if (!error || typeof error.message !== "string" || error.networkCode || error.code) return error;
  if (WS_HANDSHAKE_TIMEOUT.test(error.message)) error.networkCode = "ETIMEDOUT";
  else if (WS_CLOSED_CONNECTING.test(error.message)) error.networkCode = "ECONNRESET";
  else if (WS_UPSTREAM_UNAVAILABLE.test(error.message)) error.networkCode = "UPSTREAM_UNAVAILABLE";
  return error;
}

module.exports = { closedBeforeReady, tagWebSocketError };
