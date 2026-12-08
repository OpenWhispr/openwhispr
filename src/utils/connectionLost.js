// ESM shared by main (require(esm)) and renderer. A request that failed because
// the computer has no working internet connection reports only a low-level
// network name: Chromium's (net::ERR_*, from Electron's net.fetch and renderer
// fetch), Node's DNS and socket codes, or the renderer's "Failed to fetch".
// None of these mean anything to a user, so callers show a sentence about the
// connection instead. Cancellations (net::ERR_ABORTED), certificate and proxy
// failures, and HTTP errors are not connection losses.
const CONNECTION_LOST =
  /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|NETWORK_IO_SUSPENDED|CONNECTION_(RESET|CLOSED|REFUSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT)\b|\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b|^Failed to fetch$/;

export function isConnectionLostMessage(message) {
  return typeof message === "string" && CONNECTION_LOST.test(message.trim());
}

export const CONNECTION_LOST_CODE = "OFFLINE";
