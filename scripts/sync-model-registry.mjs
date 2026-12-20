#!/usr/bin/env node
// Keeps the app's bundled model catalog and catalog reader (src/models) equal to the
// registry in this repository (model-registry/).
//   (no flag)  regenerate the bundled files from model-registry/
//   --check    the bundled files are exactly what model-registry/ produces
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "src/models");
const registry = path.join(root, "model-registry");
const READER = {
  schema: ["registrySchema.cjs", "schema.cjs"],
  selection: ["registrySelection.js", "registrySelection.js"],
};
const HOW_TO_ADD =
  "These files are generated: add or change models in model-registry/, then run npm run model-registry:sync and commit both.";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";

// What the app bundles for the registry in `from`: its reader byte for byte, and its
// catalog as that reader validates it. `zod` resolves from model-registry/node_modules
// when it is installed there, otherwise from the app's.
export async function generate(from = registry) {
  const files = {};
  for (const [key, [, sourceName]] of Object.entries(READER))
    files[key] = await fs.readFile(path.join(from, "lib", sourceName), "utf8");
  const reader = require(path.join(from, "lib", "catalog.cjs"));
  const catalog = json(reader.validateCatalog(reader.readCatalog(path.join(from, "registry"))));
  return {
    files,
    catalog,
    metadata: {
      schemaVersion: reader.SCHEMA_VERSION,
      manifestVersion: 0,
      catalogSha256: hash(catalog),
    },
  };
}

async function sync() {
  const { files, catalog, metadata } = await generate();
  for (const [key, [name]] of Object.entries(READER))
    await fs.writeFile(path.join(output, name), files[key]);
  await fs.writeFile(path.join(output, "modelRegistryData.json"), catalog);
  await fs.writeFile(path.join(output, "registryMetadata.json"), json(metadata));
  return "Bundled the catalog from model-registry/";
}

export async function check(dir = output, from = registry) {
  const read = (name) => fs.readFile(path.join(dir, name), "utf8");
  const fail = (message) => {
    throw new Error(`${message}\n${HOW_TO_ADD}`);
  };
  const expected = await generate(from);
  for (const [key, [name]] of Object.entries(READER))
    if ((await read(name)) !== expected.files[key])
      fail(`${name} differs from model-registry/lib/${READER[key][1]}.`);
  if ((await read("modelRegistryData.json")) !== expected.catalog)
    fail("modelRegistryData.json differs from the catalog in model-registry/registry.");
  if ((await read("registryMetadata.json")) !== json(expected.metadata))
    fail("registryMetadata.json is stale.");
  return "the catalog in model-registry/";
}

async function main() {
  if (process.argv.includes("--check")) return `Verified: the app bundles ${await check()}`;
  if (process.argv.length > 2) throw new Error("Pass no flag to regenerate, or --check");
  return sync();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (message) => console.log(message),
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}
