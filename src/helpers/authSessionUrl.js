const fs = require("fs");
const path = require("path");

const DEFAULT_AUTH_URL = "https://auth.openwhispr.com";
const DEV_ENV_FILES = [".env.development.local", ".env.development", ".env.local", ".env"];

// Better Auth adds /api/auth only when the configured base URL has no path.
function getAuthBasePath(authUrl) {
  return new URL(authUrl).pathname.replace(/\/+$/, "") || "/api/auth";
}

function getSessionUrl(authUrl) {
  const url = new URL(authUrl);
  url.pathname = `${getAuthBasePath(authUrl)}/get-session`;
  return url.href;
}

function getDesktopSignInPrefix(pathname) {
  return pathname.replace(/\/+$/, "").replace(/\/api\/auth$/, "");
}

function getDesktopSignInTokenUrl(authUrl) {
  const url = new URL(authUrl);
  url.pathname = `${getDesktopSignInPrefix(url.pathname)}/api/desktop-signin/token`;
  url.search = "";
  url.hash = "";
  return url.href;
}

// The auth server the renderer signs in with. Vite inlines VITE_AUTH_URL into the
// renderer and writes the same value to runtime-env.json, so a renderer built for
// production reads it there (a VITE_AUTH_URL in the user's .env never reached the
// renderer). The dev server reads it the way Vite's loadEnv does: the shell's
// environment first, then .env.development.local, .env.development, .env.local and
// .env, where the first one that sets it wins even when it sets it empty. An empty
// value falls back to the default, as the renderer's own `|| default` does. AUTH_URL
// is never read: the renderer doesn't use it, and a shell can export it for another app.
function resolveRendererAuthUrl({ isDevelopment, env = {}, runtimeEnv = {}, devEnvFiles = [] }) {
  if (!isDevelopment) return runtimeEnv.VITE_AUTH_URL || DEFAULT_AUTH_URL;
  const source = [env, ...devEnvFiles].find((values) => values?.VITE_AUTH_URL !== undefined);
  return source?.VITE_AUTH_URL || DEFAULT_AUTH_URL;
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

// Main reads the files once per launch (Vite restarts its dev server when one changes,
// so an edit made while the app runs reaches main only at its next launch).
let envFiles = null;
function rendererEnvFiles(appRoot, isDevelopment) {
  envFiles ??= {
    runtimeEnv: readJson(path.join(appRoot, "src", "dist", "runtime-env.json")),
    devEnvFiles: isDevelopment ? DEV_ENV_FILES.map((n) => readDotenv(path.join(appRoot, n))) : [],
  };
  return envFiles;
}

// Tests only: read the files again on the next call.
function forgetRendererEnvFiles() {
  envFiles = null;
}

// The auth server for main-process requests: the one the renderer signs in with.
// `appRoot` is the repository (or app.asar) root, which holds src/dist and the .env files.
function getRendererAuthUrl({ appRoot }) {
  const isDevelopment = process.env.NODE_ENV === "development";
  return resolveRendererAuthUrl({
    isDevelopment,
    env: shellSnapshot || process.env,
    ...rendererEnvFiles(appRoot, isDevelopment),
  });
}

module.exports = {
  DEFAULT_AUTH_URL,
  captureShellEnv,
  forgetRendererEnvFiles,
  getAuthBasePath,
  getDesktopSignInTokenUrl,
  getRendererAuthUrl,
  getSessionUrl,
  resolveRendererAuthUrl,
};
