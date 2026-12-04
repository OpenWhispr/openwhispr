const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/openRouter.ts");

const ATTRIBUTION = {
  "HTTP-Referer": "https://openwhispr.com",
  "X-OpenRouter-Title": "OpenWhispr",
};

test("OpenRouter requests carry the public app identity for any API path", async () => {
  const { openRouterHeaders } = await load();
  for (const endpoint of [
    "https://openrouter.ai/api/v1/",
    "https://OPENROUTER.AI:443/api/v1/chat/completions",
    "https://openrouter.ai/api/v1/audio/transcriptions",
    // Same host rule as every other OpenRouter behaviour (credits, upload pieces).
    "openrouter.ai/api/v1",
    "https://www.openrouter.ai/api/v1",
  ]) {
    assert.deepEqual(openRouterHeaders(endpoint), ATTRIBUTION, endpoint);
  }
});

test("app identity is not sent to other hosts or malformed endpoints", async () => {
  const { openRouterHeaders } = await load();
  for (const endpoint of [
    undefined,
    null,
    "",
    "https://",
    "https://openrouter.ai.example.com/api/v1",
    "https://openrouter.ai@example.com/api/v1",
    "https://example.com/openrouter.ai",
    "https://notopenrouter.ai/api/v1",
    "https://api.openai.com/v1",
    "http://localhost:8000/v1",
  ]) {
    assert.deepEqual(openRouterHeaders(endpoint), {}, String(endpoint));
  }
});
