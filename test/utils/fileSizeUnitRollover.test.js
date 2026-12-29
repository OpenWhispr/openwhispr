const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer } = require("../lib/rendererTestHarness");

// The unit used to be picked before rounding, so a size just under the next unit printed the
// unit's upper bound: 1048575 bytes is 1023.999 KB and showed as "1024 KB" / "1024.0 KB".
test("file sizes move to the next unit when rounding reaches it", async (t) => {
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-file-size-" });
  const { formatBytes, formatDownloadBytes, formatFileSize } =
    await vite.ssrLoadModule("/utils/formatBytes.ts");

  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024 - 1), "1 MB");
  assert.equal(formatBytes(1024 ** 3 - 1, 1), "1 GB");
  assert.equal(formatBytes(1024 * 1024 - 52, 1), "1023.9 KB");

  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1536), "1.5 KB");
  assert.equal(formatFileSize(1024 * 1024 - 52), "1023.9 KB");
  assert.equal(formatFileSize(1024 * 1024 - 1), "1.0 MB");

  assert.equal(formatDownloadBytes(999_400), "999KB");
  assert.equal(formatDownloadBytes(999_600), "1.0MB");
  assert.equal(formatDownloadBytes(999_960_000), "1.00GB");
  assert.equal(formatDownloadBytes(1_500_000_000), "1.50GB");
});
