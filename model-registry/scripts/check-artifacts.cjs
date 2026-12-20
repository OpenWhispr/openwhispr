const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readCatalog } = require("../lib/catalog.cjs");
const { changedArtifacts, verifyArtifact } = require("../lib/artifacts.cjs");

const REGISTRY_FILES = [
  "parakeet",
  "legacy",
  "whisper",
  "transcription-providers",
  "cloud-providers",
  "enterprise-providers",
  "local-gguf",
];

function catalogAt(ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-registry-base-"));
  try {
    for (const name of REGISTRY_FILES) {
      const text = execFileSync("git", ["show", `${ref}:model-registry/registry/${name}.json`], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      fs.writeFileSync(path.join(dir, `${name}.json`), text);
    }
    return readCatalog(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  const ref = process.argv[2] || "origin/main";
  const artifacts = changedArtifacts(readCatalog(), catalogAt(ref));
  const problems = [];
  for (const artifact of artifacts) problems.push(...(await verifyArtifact(artifact)));
  if (problems.length)
    throw new Error(`Downloads do not match the catalog:\n${problems.join("\n")}`);
  console.log(
    `Checked ${artifacts.length} downloads new or changed since ${ref} against their sources.`
  );
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
