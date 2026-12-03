const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  removeExtractDir,
  createExtractDir,
  cleanupAbandonedExtractDirs,
} = require("../../src/helpers/extractDirReset");

// Windows antivirus can hold a file it is scanning for a moment; rm must retry it.
test("removeExtractDir retries a briefly locked file", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extract-reset-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "extracted");
  fs.mkdirSync(dir);
  const rm = fs.promises.rm;
  const calls = [];
  t.after(() => {
    fs.promises.rm = rm;
  });
  fs.promises.rm = async (target, options) => {
    calls.push(options);
    if (!options.maxRetries) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return rm(target, options);
  };

  await removeExtractDir(dir);

  assert.ok(!fs.existsSync(dir));
  assert.ok(calls[0].maxRetries > 0 && calls[0].retryDelay > 0);
});

test("abandoned extract folders go once a day old; fresh ones stay", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extract-reset-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = await createExtractDir(root);
  const fresh = await createExtractDir(root);
  const unrelated = path.join(root, "openwhispr-extract-notes");
  fs.mkdirSync(unrelated);
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const dir of [old, unrelated]) fs.utimesSync(dir, dayAgo, dayAgo);
  assert.match(path.basename(old), /^openwhispr-extract-[a-zA-Z0-9]{6}$/);

  await cleanupAbandonedExtractDirs(root);

  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
  assert.ok(fs.existsSync(unrelated));
});
