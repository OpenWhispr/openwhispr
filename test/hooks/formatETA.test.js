const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer } = require("../lib/rendererTestHarness");

test("formatETA rounds before it splits minutes and seconds", async (t) => {
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-format-eta-" });
  const { formatETA } = await vite.ssrLoadModule("/hooks/useModelDownload.ts");

  assert.equal(formatETA(5), "5s");
  assert.equal(formatETA(59.4), "59s");
  assert.equal(formatETA(59.6), "1m 0s");
  assert.equal(formatETA(61), "1m 1s");
  assert.equal(formatETA(119.6), "2m 0s");
  assert.equal(formatETA(3599.7), "60m 0s");
});
