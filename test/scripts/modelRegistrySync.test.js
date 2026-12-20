const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const models = path.join(__dirname, "../../src/models");
const BUNDLED = [
  "modelRegistryData.json",
  "registryMetadata.json",
  "registrySchema.cjs",
  "registrySelection.js",
];

// A copy beside the repo's node_modules, so the copied reader's `zod` import resolves.
function bundledCopy(t) {
  const dir = fs.mkdtempSync(path.join(__dirname, "../../node_modules/.cache-sync-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of BUNDLED) fs.copyFileSync(path.join(models, name), path.join(dir, name));
  return dir;
}

test("the app bundles exactly what model-registry/ produces", async (t) => {
  const { check } = await import("../../scripts/sync-model-registry.mjs");
  assert.match(await check(bundledCopy(t)), /model-registry\//);
});

test("verify rejects a hand-edited copy and says how to change models", async (t) => {
  const { check } = await import("../../scripts/sync-model-registry.mjs");
  for (const [file, edit] of [
    ["modelRegistryData.json", (text) => text.replace('"GPT-6 Luna"', '"GPT-6 Luna!"')],
    ["registrySelection.js", (text) => `${text}\n// local tweak\n`],
    [
      "registryMetadata.json",
      (text) => text.replace(/"catalogSha256": "[a-f0-9]{4}/, '"catalogSha256": "0000'),
    ],
    [
      "registryMetadata.json",
      (text) => text.replace('"manifestVersion": 0', '"manifestVersion": 7'),
    ],
  ]) {
    const dir = bundledCopy(t);
    const target = path.join(dir, file);
    const before = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, edit(before));
    assert.notEqual(fs.readFileSync(target, "utf8"), before, file);
    await assert.rejects(check(dir), /npm run model-registry:sync/, file);
  }
});

test("the app bundles the catalog and its reader, with no signed-publication machinery", () => {
  for (const name of ["registryEnvelope.cjs", "registryTrustedKeys.json", "registryBundle.json"])
    assert.equal(fs.existsSync(path.join(models, name)), false, name);
  const metadata = JSON.parse(fs.readFileSync(path.join(models, "registryMetadata.json"), "utf8"));
  assert.deepEqual(Object.keys(metadata).sort(), [
    "catalogSha256",
    "manifestVersion",
    "schemaVersion",
  ]);
  for (const dir of ["compat", "scripts/publish.cjs", "lib/envelope.cjs", "trusted-keys.json"])
    assert.equal(fs.existsSync(path.join(__dirname, "../../model-registry", dir)), false, dir);
});

test("the catalog carries no OpenWhispr Cloud section", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(models, "modelRegistryData.json"), "utf8"));
  assert.equal("openwhisprCloudModels" in catalog, false);
});
