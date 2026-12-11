const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuthClient } = require("better-auth/client");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  DEFAULT_AUTH_URL,
  captureShellEnv,
  forgetRendererEnvFiles,
  getDesktopSignInTokenUrl,
  getRendererAuthUrl,
  getSessionUrl,
  resolveRendererAuthUrl,
} = require("../../src/helpers/authSessionUrl");

const repoRoot = path.join(__dirname, "..", "..");

// An app root with the given files, e.g. { ".env": "VITE_AUTH_URL=…" }.
function appRootWith(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auth-url-root-"));
  forgetRendererEnvFiles();
  t.after(() => {
    forgetRendererEnvFiles();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

// Sets process.env values for one test, as main.js's dotenv calls would.
function withEnv(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("main and the Better Auth client request the same session URL", async () => {
  for (const baseURL of [
    "https://auth.example.com",
    "https://auth.example.com/",
    "https://auth.example.com/api/auth",
    "https://auth.example.com/api/auth/",
    "https://auth.example.com/custom/auth",
    "http://localhost:3000/custom/auth/",
  ]) {
    let requestedUrl;
    const client = createAuthClient({
      baseURL,
      fetchOptions: {
        customFetchImpl: async (url) => {
          requestedUrl = String(url);
          return Response.json(null);
        },
      },
    });
    await client.getSession();
    assert.equal(getSessionUrl(baseURL), requestedUrl, baseURL);
  }
});

test("desktop sign-in token URL preserves deployment prefixes and strips query/hash", () => {
  const origin = "https://auth.example.com";
  for (const [basePath, expectedPrefix] of [
    ["", ""],
    ["/", ""],
    ["/api/auth", ""],
    ["/tenant/api/auth/", "/tenant"],
    ["/tenant/", "/tenant"],
  ]) {
    const authUrl = `${origin}${basePath}`;
    assert.equal(
      getDesktopSignInTokenUrl(authUrl),
      `${origin}${expectedPrefix}/api/desktop-signin/token`,
      authUrl
    );
  }

  assert.equal(
    getDesktopSignInTokenUrl("https://auth.example.com/tenant/api/auth/?foo=bar#section"),
    "https://auth.example.com/tenant/api/desktop-signin/token"
  );
  assert.equal(
    getDesktopSignInTokenUrl("https://auth.example.com/?x=1#top"),
    "https://auth.example.com/api/desktop-signin/token"
  );
});

test("a packaged app asks the auth server built into its renderer", () => {
  const env = { AUTH_URL: "https://shell.example", VITE_AUTH_URL: "https://user-env.example" };
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: false,
      env,
      runtimeEnv: { VITE_AUTH_URL: "https://built.example" },
    }),
    "https://built.example"
  );
  // A build without VITE_AUTH_URL signs in at the default, whatever .env says.
  assert.equal(
    resolveRendererAuthUrl({ isDevelopment: false, env, runtimeEnv: { VITE_AUTH_URL: "" } }),
    DEFAULT_AUTH_URL
  );
});

test("the dev server's auth URL follows Vite's env precedence and never AUTH_URL", () => {
  const files = [
    {},
    { VITE_AUTH_URL: "https://development.example" },
    {},
    { VITE_AUTH_URL: "https://dotenv.example" },
  ];
  const stale = { VITE_AUTH_URL: "https://stale-build.example" };
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: true,
      env: { VITE_AUTH_URL: "https://shell.example" },
      runtimeEnv: stale,
      devEnvFiles: files,
    }),
    "https://shell.example"
  );
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: true,
      env: { AUTH_URL: "https://other-app.example" },
      runtimeEnv: stale,
      devEnvFiles: files,
    }),
    "https://development.example"
  );
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: true,
      env: { AUTH_URL: "https://other-app.example" },
      runtimeEnv: stale,
    }),
    DEFAULT_AUTH_URL
  );
  // An empty value set earlier still wins, as in Vite's loadEnv, and reads as the default.
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: true,
      env: { VITE_AUTH_URL: "" },
      devEnvFiles: files,
    }),
    DEFAULT_AUTH_URL
  );
  assert.equal(
    resolveRendererAuthUrl({
      isDevelopment: true,
      env: {},
      devEnvFiles: [{ VITE_AUTH_URL: "" }, ...files],
    }),
    DEFAULT_AUTH_URL
  );
});

test("the dev server's auth URL ignores what main's dotenv calls put in process.env", (t) => {
  t.after(() => captureShellEnv(null));
  const root = appRootWith(t, {
    ".env": "VITE_AUTH_URL=https://prod.example\n",
    ".env.development": "VITE_AUTH_URL=http://localhost:3000\n",
  });
  // The shell exported nothing; main.js then loaded .env (and userData's .env) into
  // process.env, as it does before any auth request.
  captureShellEnv({ PATH: "/usr/bin" });
  withEnv(t, { VITE_AUTH_URL: "https://prod.example", NODE_ENV: "development" });
  assert.equal(getRendererAuthUrl({ appRoot: root }), "http://localhost:3000");

  // A value the shell itself exported still comes first, as in Vite.
  captureShellEnv({ VITE_AUTH_URL: "https://shell.example" });
  assert.equal(getRendererAuthUrl({ appRoot: root }), "https://shell.example");
});

test("a renderer built for production is read from runtime-env.json, packaged or not", (t) => {
  const root = appRootWith(t, {
    "src/dist/runtime-env.json": JSON.stringify({ VITE_AUTH_URL: "https://built.example" }),
    ".env.development": "VITE_AUTH_URL=http://localhost:3000\n",
  });
  // `npm start`: an unpackaged app with a production renderer and no NODE_ENV.
  withEnv(t, { NODE_ENV: undefined, VITE_AUTH_URL: "https://dotenv.example" });
  assert.equal(getRendererAuthUrl({ appRoot: root }), "https://built.example");
});

test("no main-process code reads AUTH_URL", () => {
  const files = [
    path.join(repoRoot, "main.js"),
    ...fs
      .readdirSync(path.join(repoRoot, "src", "helpers"), { recursive: true })
      .filter((name) => /\.(c|m)?js$/.test(name))
      .map((name) => path.join(repoRoot, "src", "helpers", name)),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /process\.env\.AUTH_URL\b/, path.relative(repoRoot, file));
  }
});
