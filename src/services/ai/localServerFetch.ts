import { buildLocalInferenceError } from "../../utils/localInferenceError";
import { applyThinkingSuppression } from "./thinkingSuppression";

/**
 * Asks main for the port serving `model`. Main can wait up to a minute for
 * another model's answer first, so a cancel rejects at once with the signal's
 * reason and tells main to stop waiting rather than swap the model in.
 */
export async function startLocalServer(
  model: string,
  signal?: AbortSignal | null
): Promise<number> {
  signal?.throwIfAborted();
  const requestId = crypto.randomUUID();
  let onAbort = (): void => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => {
      void window.electronAPI.llamaServerCancelStart(requestId);
      reject(signal?.reason);
    };
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const server = await Promise.race([
      window.electronAPI.llamaServerStart(model, requestId),
      cancelled,
    ]);
    if (!server.success || !server.port) {
      throw buildLocalInferenceError({
        error: server.error || "Failed to start local model server",
        code: server.code,
      });
    }
    return server.port;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Asks main for the server before every request of a local chat turn. The turn's
 * model can be swapped out while a tool runs, and the next server usually reuses
 * the port, so the next step would otherwise be answered by the wrong model.
 */
export function localServerFetch(
  model: string,
  disableThinking?: boolean,
  cachePrompt = false
): typeof fetch {
  // The OpenAI SDK doesn't expose llama.cpp's template settings. Send the same
  // fields as a text-only turn on every step, including after a tool result.
  const params: Record<string, unknown> = {};
  if (cachePrompt) params.cache_prompt = true;
  const suppressed = applyThinkingSuppression(params, model, "local", { disableThinking });
  return async (input, init) => {
    const port = await startLocalServer(model, init?.signal);
    const url = new URL(input instanceof Request ? input.url : String(input));
    url.port = String(port);
    if ((suppressed || cachePrompt) && typeof init?.body === "string") {
      init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...params }) };
    }
    return fetch(url, init);
  };
}
