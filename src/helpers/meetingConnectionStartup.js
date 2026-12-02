const { setTimeout: delay } = require("node:timers/promises");

const retryDelays = [1000, 3000];
const transientCodes = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

async function connectMeetingWithRetry(connect, signal, onRetry) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await connect();
    } catch (error) {
      signal.throwIfAborted();
      const code = error.networkCode ?? error.code ?? error.cause?.code;
      if (error.fatal || !transientCodes.has(code)) throw error;
      if (attempt === retryDelays.length) {
        throw Object.assign(new Error(error.message, { cause: error }), {
          code: "MEETING_CONNECTION_RETRIES_EXHAUSTED",
        });
      }
      onRetry(attempt + 1, code);
      await delay(retryDelays[attempt], undefined, { signal });
    }
  }
}

module.exports = { connectMeetingWithRetry };
