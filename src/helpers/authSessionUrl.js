const fs = require("fs");
const path = require("path");

const DEFAULT_AUTH_URL = "https://auth.openwhispr.com";
const DEV_ENV_FILES = [".env.development.local", ".env.development", ".env.local", ".env"];

// Better Auth adds /api/auth only when the configured base URL has no path.
function getSessionUrl(authUrl) {
  const url = new URL(authUrl);
  const basePath = url.pathname.replace(/\/+$/, "") || "/api/auth";
  url.pathname = `${basePath}/get-session`;
  return url.href;
}

// The auth server the renderer signs in with. Vite inlines VITE_AUTH_URL into the
// renderer and writes the same value to runtime-env.json, so a renderer built for
// production reads it there (a VITE_AUTH_URL in the user's .env never reached the
// renderer). The dev server reads it the way Vite's loadEnv does: the shell's
// environment first, then .env.development.local, .env.development, .env.local and
// .env. AUTH_URL is never read: the renderer doesn't use it, and a shell can export
// it for another app.
function resolveRendererAuthUrl({ isDevelopment, env = {}, runtimeEnv = {}, devEnvFiles = [] }) {
  if (!isDevelopment) return runtimeEnv.VITE_AUTH_URL || DEFAULT_AUTH_URL;
  if (env.VITE_AUTH_URL) return env.VITE_AUTH_URL;
  for (const values of devEnvFiles) {
    if (values?.VITE_AUTH_URL) return values.VITE_AUTH_URL;
  }
  return DEFAULT_AUTH_URL;
}

// main.js loads .env files into process.env before anything asks for the auth URL,
// so process.env no longer says what the shell exported. main.js records the
// shell's value before its first dotenv call; until then (tests, tools that never
// run main.js) the live environment stands in for the shell.
let shellSnapshot = null;
function captureShellEnv(env = process.env) {
  shellSnapshot = env ? { VITE_AUTH_URL: env.VITE_AUTH_URL } : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function readDotenv(file) {
  try {
    return require("dotenv").parse(fs.readFileSync(file));
  } catch {
    return {};
  }
}

// Files are read once per app root: Vite reads them only when the dev server starts.
const filesByRoot = new Map();
function rendererEnvFiles(appRoot, isDevelopment) {
  const key = `${isDevelopment ? "dev" : "build"}:${appRoot}`;
  if (!filesByRoot.has(key)) {
    filesByRoot.set(
      key,
      isDevelopment
        ? {
            runtimeEnv: {},
            devEnvFiles: DEV_ENV_FILES.map((n) => readDotenv(path.join(appRoot, n))),
          }
        : { runtimeEnv: readJson(path.join(appRoot, "src", "dist", "runtime-env.json")) }
    );
  }
  return filesByRoot.get(key);
}

// The auth server for main-process requests: the one the renderer signs in with.
// `appRoot` is the repository (or app.asar) root, which holds src/dist and the .env files.
function getRendererAuthUrl({ appRoot, isDevelopment = process.env.NODE_ENV === "development" }) {
  return resolveRendererAuthUrl({
    isDevelopment,
    env: shellSnapshot || process.env,
    ...rendererEnvFiles(appRoot, isDevelopment),
  });
}

module.exports = {
  DEFAULT_AUTH_URL,
  captureShellEnv,
  getRendererAuthUrl,
  getSessionUrl,
  resolveRendererAuthUrl,
};
