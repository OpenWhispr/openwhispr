// Loaded by the renderer and the main process alike: erasable TypeScript
// syntax only, explicit import extensions.
import { matchesHost } from "./urlUtils.ts";

// OpenRouter is reached from its own tab or from a Custom endpoint typed by
// hand. Both post to this host and share its limits, so every OpenRouter rule
// (credits, dictionary, upload pieces, attribution) keys on the host, not the
// provider id.
export function isOpenRouterEndpoint(endpoint: string | null | undefined): boolean {
  return matchesHost(endpoint, "openrouter.ai");
}

// OpenRouter names the app in its activity log from these headers; without
// them every request shows as "Unknown". It keys the app on the URL, which
// openwhispr.com already registers.
export function openRouterHeaders(endpoint: string | null | undefined): Record<string, string> {
  return isOpenRouterEndpoint(endpoint)
    ? { "HTTP-Referer": "https://openwhispr.com", "X-OpenRouter-Title": "OpenWhispr" }
    : {};
}
