#!/usr/bin/env node

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// CoreML/ANE Parakeet sidecar is macOS Apple Silicon (arm64) only.
if (process.platform !== "darwin") {
  process.exit(0);
}

const archIndex = process.argv.indexOf("--arch");
const targetArch =
  (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

if (targetArch !== "arm64") {
  process.exit(0);
}

const ARM64_CPU_TYPE = 0x0100000c;
const FLUIDAUDIO_REPO = "https://github.com/FluidInference/FluidAudio.git";
const FLUIDAUDIO_TAG = "0.18.5";
const FLUIDAUDIO_REVISION = "84f3724aa6fd7b53cb90360270acdf0276665fb4";

const projectRoot = path.resolve(__dirname, "..");
const packageDir = path.join(projectRoot, "resources", "macos-parakeet-coreml");
const vendorFluidAudioDir = path.join(packageDir, ".vendor", "FluidAudio");
const packageManifest = path.join(packageDir, "Package.swift");
const mainSwift = path.join(packageDir, "Sources", "ParakeetCoreMLServer", "main.swift");
const buildDir = path.join(packageDir, ".build");
const manifestHashFile = path.join(buildDir, ".manifest.hash");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "parakeet-coreml-darwin-arm64");
const hashFile = path.join(outputDir, ".parakeet-coreml.arm64.hash");

const ASR_MANAGER_UNPATCHED = `        var workingConfig = config
        if config.tdtConfig.blankId != models.version.blankId {
            let adaptedTdtConfig = TdtConfig(
                includeTokenDuration: config.tdtConfig.includeTokenDuration,
                maxSymbolsPerStep: config.tdtConfig.maxSymbolsPerStep,
                durationBins: config.tdtConfig.durationBins,
                blankId: models.version.blankId,`;

const ASR_MANAGER_PATCHED = `        let modelBlankId = max(models.version.blankId, (models.vocabulary.keys.max() ?? -1) + 1)
        var workingConfig = config
        if config.tdtConfig.blankId != modelBlankId {
            let adaptedTdtConfig = TdtConfig(
                includeTokenDuration: config.tdtConfig.includeTokenDuration,
                maxSymbolsPerStep: config.tdtConfig.maxSymbolsPerStep,
                durationBins: config.tdtConfig.durationBins,
                blankId: modelBlankId,`;

function log(message) {
  console.log(`[parakeet-coreml] ${message}`);
}

function verifyArm64MachO(binaryPath) {
  try {
    const fd = fs.openSync(binaryPath, "r");
    const header = Buffer.alloc(8);
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    return header.readUInt32LE(0) === 0xfeedfacf && header.readInt32LE(4) === ARM64_CPU_TYPE;
  } catch {
    return false;
  }
}

function computeSourceHash() {
  const hash = crypto.createHash("sha256");
  for (const file of [__filename, packageManifest, mainSwift]) {
    if (fs.existsSync(file)) {
      hash.update(fs.readFileSync(file, "utf8"));
    }
  }
  return hash.digest("hex");
}

function computeManifestHash() {
  return crypto
    .createHash("sha256")
    .update(FLUIDAUDIO_REVISION)
    .update(fs.readFileSync(packageManifest, "utf8"))
    .digest("hex");
}

function runSwiftBuild() {
  return spawnSync("swift", ["build", "-c", "release", "--arch", "arm64"], {
    cwd: packageDir,
    stdio: "inherit",
  });
}

function getGitRevision(dir) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

function ensurePatchedFluidAudio() {
  const asrManagerPath = path.join(
    vendorFluidAudioDir,
    "Sources",
    "FluidAudio",
    "ASR",
    "Parakeet",
    "SlidingWindow",
    "TDT",
    "AsrManager.swift"
  );

  if (
    !fs.existsSync(asrManagerPath) ||
    getGitRevision(vendorFluidAudioDir) !== FLUIDAUDIO_REVISION
  ) {
    log(`Fetching FluidAudio ${FLUIDAUDIO_TAG} (${FLUIDAUDIO_REVISION.slice(0, 10)})...`);
    fs.rmSync(vendorFluidAudioDir, { recursive: true, force: true });
    fs.mkdirSync(vendorFluidAudioDir, { recursive: true });

    for (const args of [
      ["init", "-q"],
      ["remote", "add", "origin", FLUIDAUDIO_REPO],
      ["fetch", "--depth", "1", "origin", FLUIDAUDIO_REVISION],
      ["checkout", "-q", "FETCH_HEAD"],
    ]) {
      const step = spawnSync("git", args, { cwd: vendorFluidAudioDir, stdio: "inherit" });
      if (step.status !== 0) {
        console.error(
          `[parakeet-coreml] Failed to fetch FluidAudio ${FLUIDAUDIO_TAG} (${args.join(" ")}).`
        );
        process.exit(step.status ?? 1);
      }
    }

    const fetchedRev = getGitRevision(vendorFluidAudioDir);
    if (fetchedRev !== FLUIDAUDIO_REVISION) {
      console.error(
        `[parakeet-coreml] FluidAudio ${FLUIDAUDIO_TAG} resolved to unexpected commit ${fetchedRev} (expected ${FLUIDAUDIO_REVISION}).`
      );
      process.exit(1);
    }
  }

  const src = fs.readFileSync(asrManagerPath, "utf8");
  if (src.includes(ASR_MANAGER_PATCHED)) {
    return;
  }
  if (!src.includes(ASR_MANAGER_UNPATCHED)) {
    console.error(
      `[parakeet-coreml] Failed to locate blankId adaptation block in ${asrManagerPath}.`
    );
    process.exit(1);
  }

  fs.chmodSync(asrManagerPath, 0o644);
  fs.writeFileSync(asrManagerPath, src.replace(ASR_MANAGER_UNPATCHED, ASR_MANAGER_PATCHED), "utf8");
  log("Applied dynamic vocabulary blankId support to FluidAudio AsrManager.swift");
}

if (!fs.existsSync(packageManifest) || !fs.existsSync(mainSwift)) {
  console.error(`[parakeet-coreml] Swift package sources not found in ${packageDir}`);
  process.exit(1);
}

fs.mkdirSync(outputDir, { recursive: true });

const currentHash = computeSourceHash();
const savedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : "";

if (
  fs.existsSync(outputBinary) &&
  verifyArm64MachO(outputBinary) &&
  savedHash === currentHash &&
  !process.argv.includes("--force")
) {
  process.exit(0);
}

ensurePatchedFluidAudio();

const manifestHash = computeManifestHash();
const hadBuildDir = fs.existsSync(buildDir);
const savedManifestHash = fs.existsSync(manifestHashFile)
  ? fs.readFileSync(manifestHashFile, "utf8").trim()
  : "";
if (hadBuildDir && savedManifestHash !== manifestHash) {
  log("Package manifest changed; clearing stale SwiftPM build cache...");
  fs.rmSync(buildDir, { recursive: true, force: true });
}

log(`Building macOS arm64 CoreML Parakeet sidecar (FluidAudio ${FLUIDAUDIO_TAG})...`);
let result = runSwiftBuild();
if (result.status !== 0 && fs.existsSync(buildDir) && savedManifestHash === manifestHash) {
  log("Retrying CoreML Parakeet build after cleaning SwiftPM cache...");
  fs.rmSync(buildDir, { recursive: true, force: true });
  result = runSwiftBuild();
}

if (result.status !== 0) {
  console.error("[parakeet-coreml] Failed to build parakeet-coreml-darwin-arm64.");
  process.exit(result.status ?? 1);
}

fs.writeFileSync(manifestHashFile, manifestHash);

const builtBinary = path.join(
  packageDir,
  ".build",
  "arm64-apple-macosx",
  "release",
  "parakeet-coreml"
);
const fallbackBinary = path.join(packageDir, ".build", "release", "parakeet-coreml");
const sourceBinary = fs.existsSync(builtBinary) ? builtBinary : fallbackBinary;

if (!fs.existsSync(sourceBinary)) {
  console.error(`[parakeet-coreml] Built binary not found at ${builtBinary}`);
  process.exit(1);
}

fs.copyFileSync(sourceBinary, outputBinary);
fs.chmodSync(outputBinary, 0o755);

if (!verifyArm64MachO(outputBinary)) {
  console.error("[parakeet-coreml] FATAL: Compiled binary is not arm64 Mach-O.");
  process.exit(1);
}

fs.writeFileSync(hashFile, currentHash);
log(`Successfully built ${outputBinary}`);
