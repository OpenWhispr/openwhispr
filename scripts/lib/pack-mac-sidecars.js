const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createZstdCompress, constants } = require("node:zlib");
const { appId, mac } = require("../../electron-builder.json");
const { version } = require("../../package.json");

// afterPack runs before signing. Use the same release's already-signed full
// app so compressing a helper never skips its normal Developer ID signature.
async function packMacSidecars(resourcesDir, arch, env = process.env) {
  if (env.OPENWHISPR_MAC_PROFILE !== "lean") return;
  const app = env.OPENWHISPR_SIGNED_MAC_APP;
  const team = mac.identity.match(/\(([A-Z0-9]{10})\)$/)?.[1];
  if (!app || !path.isAbsolute(app) || !team || !["arm64", "x64"].includes(arch)) {
    throw new Error("Lean macOS requires OPENWHISPR_SIGNED_MAC_APP and an arm64 or x64 build");
  }
  const name = `qdrant-darwin-${arch}`;
  const source = path.join(app, "Contents", "Resources", "bin", name);
  const target = path.join(resourcesDir, "bin", name);
  const requirement = `anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`;
  for (const file of [app, source]) {
    const identity = file === app ? ` and identifier "${appId}"` : "";
    childProcess.execFileSync("/usr/bin/codesign", [
      "--verify",
      "--strict",
      "--all-architectures",
      `--test-requirement==${requirement}${identity}`,
      file,
    ]);
  }
  const signedVersion = childProcess
    .execFileSync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", path.join(app, "Contents", "Info.plist")],
      { encoding: "utf8" }
    )
    .trim();
  if (signedVersion !== version) throw new Error("Lean macOS requires the same full app version");
  childProcess.execFileSync("/usr/bin/lipo", [
    source,
    "-verify_arch",
    arch === "arm64" ? "arm64" : "x86_64",
  ]);

  const hash = createHash("sha256");
  const input = fs.createReadStream(source);
  input.on("data", (chunk) => hash.update(chunk));
  await pipeline(
    input,
    createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 9 } }),
    fs.createWriteStream(`${target}.zst`, { flags: "wx" })
  );
  fs.writeFileSync(`${target}.sha256`, hash.digest("hex"), { flag: "wx" });
  fs.unlinkSync(target);
}

module.exports = { packMacSidecars };
