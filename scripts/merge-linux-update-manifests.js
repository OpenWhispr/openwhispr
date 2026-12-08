#!/usr/bin/env node
// Merges per-target latest-linux-*.yml manifests produced by parallel Linux
// packaging jobs into a single latest-linux.yml matching electron-builder's
// combined output (AppImage as the primary auto-update path, plus deb/rpm entries).

const fs = require("node:fs");
const yaml = require("js-yaml");

function mergeLinuxManifests(manifests) {
  if (!Array.isArray(manifests) || manifests.length === 0) {
    throw new Error("mergeLinuxManifests requires at least one manifest");
  }

  const primary =
    manifests.find((manifest) => manifest?.path?.endsWith(".AppImage")) || manifests[0];
  const seenUrls = new Set();
  const files = [];

  for (const manifest of [primary, ...manifests.filter((item) => item !== primary)]) {
    if (!manifest || !Array.isArray(manifest.files)) continue;
    for (const file of manifest.files) {
      if (!file?.url || seenUrls.has(file.url)) continue;
      seenUrls.add(file.url);
      files.push(file);
    }
  }

  return {
    version: primary.version,
    files,
    path: primary.path,
    sha512: primary.sha512,
    releaseDate: primary.releaseDate,
  };
}

function main() {
  const [outputPath, ...inputPaths] = process.argv.slice(2);
  if (!outputPath || inputPaths.length === 0) {
    console.error(
      "Usage: node scripts/merge-linux-update-manifests.js <output.yml> <input1.yml> [input2.yml ...]"
    );
    process.exit(1);
  }

  const manifests = inputPaths.map((inputPath) => yaml.load(fs.readFileSync(inputPath, "utf8")));
  const merged = mergeLinuxManifests(manifests);
  fs.writeFileSync(outputPath, yaml.dump(merged, { lineWidth: -1 }), "utf8");
}

if (require.main === module) {
  main();
}

module.exports = { mergeLinuxManifests };
