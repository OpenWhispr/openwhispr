const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuthClient } = require("better-auth/client");
const {
  DEFAULT_AUTH_URL,
  getSessionUrl,
  resolveRendererAuthUrl,
} = require("../../src/helpers/authSessionUrl");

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

test("a packaged app asks the auth server built into its renderer", () => {
  const env = { AUTH_URL: "https://shell.example", VITE_AUTH_URL: "https://user-env.example" };
  assert.equal(
    resolveRendererAuthUrl({
      isPackaged: true,
      env,
      runtimeEnv: { VITE_AUTH_URL: "https://built.example" },
    }),
    "https://built.example"
  );
  // A build without VITE_AUTH_URL signs in at the default, whatever .env says.
  assert.equal(
    resolveRendererAuthUrl({ isPackaged: true, env, runtimeEnv: { VITE_AUTH_URL: "" } }),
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
      isPackaged: false,
      env: { VITE_AUTH_URL: "https://shell.example" },
      runtimeEnv: stale,
      devEnvFiles: files,
    }),
    "https://shell.example"
  );
  assert.equal(
    resolveRendererAuthUrl({
      isPackaged: false,
      env: { AUTH_URL: "https://other-app.example" },
      runtimeEnv: stale,
      devEnvFiles: files,
    }),
    "https://development.example"
  );
  assert.equal(
    resolveRendererAuthUrl({
      isPackaged: false,
      env: { AUTH_URL: "https://other-app.example" },
      runtimeEnv: stale,
    }),
    DEFAULT_AUTH_URL
  );
});
