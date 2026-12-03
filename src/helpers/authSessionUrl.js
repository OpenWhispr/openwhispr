const DEFAULT_AUTH_URL = "https://auth.openwhispr.com";

// Better Auth adds /api/auth only when the configured base URL has no path.
function getSessionUrl(authUrl) {
  const url = new URL(authUrl);
  const basePath = url.pathname.replace(/\/+$/, "") || "/api/auth";
  url.pathname = `${basePath}/get-session`;
  return url.href;
}

// The auth server the renderer signs in with. Vite inlines VITE_AUTH_URL into the
// renderer and writes the same value to runtime-env.json, so a packaged app reads it
// there (a VITE_AUTH_URL in the user's .env never reached the renderer). The dev
// server reads it the way Vite's loadEnv does: the shell's environment first, then
// .env.development.local, .env.development, .env.local and .env. AUTH_URL is never
// read: the renderer doesn't use it, and a shell can export it for another app.
function resolveRendererAuthUrl({ isPackaged, env = {}, runtimeEnv = {}, devEnvFiles = [] }) {
  if (isPackaged) return runtimeEnv.VITE_AUTH_URL || DEFAULT_AUTH_URL;
  if (env.VITE_AUTH_URL) return env.VITE_AUTH_URL;
  for (const values of devEnvFiles) {
    if (values?.VITE_AUTH_URL) return values.VITE_AUTH_URL;
  }
  return DEFAULT_AUTH_URL;
}

module.exports = { DEFAULT_AUTH_URL, getSessionUrl, resolveRendererAuthUrl };
