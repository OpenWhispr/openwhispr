const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuthClient } = require("better-auth/client");
const { getSessionUrl } = require("../../src/helpers/authSessionUrl");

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
