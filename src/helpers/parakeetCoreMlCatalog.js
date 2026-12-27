const fs = require("fs");
const os = require("os");
const path = require("path");

const MINIMUM_COREML_DARWIN_MAJOR = 23; // macOS 14 Sonoma

// CoreML/ANE Parakeet & Orukeet artifact descriptors for macOS Apple Silicon (arm64).
// Kept separate from model-registry/registry/parakeet.json so older app versions'
// strict Zod schemas continue passing model-registry:verify untouched.
const COREML_SUBDIR = "coreml";
const INSTALL_RECEIPT_FILE = ".install-receipt.json";

const COREML_MODEL_CATALOG = {
  "openwhispr-ribbon-1": {
    kind: "zip",
    archiveUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/54e728bc1eaa755c71c825240fd751088f534d08/coreml/openwhispr-ribbon-1-clean-coreml.zip",
    sha256: "314ec54016f7e34c4ee6e9360b03312b1deb10dbd45a680384e0e22d24a07408",
    archiveRoot: "openwhispr-ribbon-1-clean-coreml",
    manifestArtifact: "clean",
    manifestUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/54e728bc1eaa755c71c825240fd751088f534d08/config.json",
    expectedSizeBytes: 555_989_755,
    version: "v3",
    precision: "int8",
    requiredEntries: [
      "Preprocessor.mlmodelc",
      "Encoder.mlmodelc",
      "Decoder.mlmodelc",
      "JointDecisionv3.mlmodelc",
      "parakeet_vocab.json",
    ],
  },
  "parakeet-unified-en-0.6b": {
    kind: "hf-tree",
    hfRepo: "FluidInference/parakeet-unified-en-0.6b-coreml",
    version: "unified",
    precision: "int8",
    expectedSizeBytes: 613_000_000,
    requiredEntries: [
      "parakeet_unified_encoder_int8.mlmodelc",
      "parakeet_unified_decoder.mlmodelc",
      "parakeet_unified_joint_decision_single_step.mlmodelc",
      "vocab.json",
      "metadata.json",
      "config.json",
    ],
  },
  "parakeet-tdt-0.6b-v3": {
    kind: "hf-tree",
    hfRepo: "FluidInference/parakeet-tdt-0.6b-v3-coreml",
    version: "v3",
    precision: "int8",
    expectedSizeBytes: 510_000_000,
    requiredEntries: [
      "Preprocessor.mlmodelc",
      "Encoder.mlmodelc",
      "Decoder.mlmodelc",
      "JointDecisionv3.mlmodelc",
      "parakeet_vocab.json",
    ],
  },
  "orukeet-v0.1.0": {
    kind: "zip",
    archiveUrl:
      "https://huggingface.co/oruk/orukeet/resolve/main/coreml/orukeet-r3-coreml-baseline.zip",
    sha256: "b2a6efc4ed3280c860f29b3e2e2ea242ade14c6482c94f1c8d3e8551d5edb626",
    archiveRoot: "orukeet-r3-coreml-baseline",
    expectedSizeBytes: 466_579_851,
    version: "v3",
    precision: "int8",
    requiredEntries: [
      "Preprocessor.mlpackage",
      "Encoder.mlpackage",
      "Decoder.mlpackage",
      "JointDecisionv3.mlpackage",
      "parakeet_vocab.json",
    ],
  },
  "parakeet-tdt-110m-en": {
    kind: "hf-tree",
    hfRepo: "FluidInference/parakeet-tdt-ctc-110m-coreml",
    version: "tdt110m",
    precision: "int8",
    expectedSizeBytes: 185_000_000,
    requiredEntries: [
      "Preprocessor.mlmodelc",
      "Decoder.mlmodelc",
      "JointDecision.mlmodelc",
      "parakeet_vocab.json",
    ],
  },
};

function isAppleSiliconMac(
  platform = process.platform,
  arch = process.arch,
  darwinRelease = platform === process.platform && platform === "darwin" ? os.release() : undefined
) {
  if (platform !== "darwin" || arch !== "arm64") return false;
  if (typeof darwinRelease === "string" && darwinRelease.length > 0) {
    const major = Number.parseInt(darwinRelease.split(".")[0], 10);
    if (Number.isFinite(major) && major < MINIMUM_COREML_DARWIN_MAJOR) return false;
  }
  return true;
}

function getCoreMlModelSpec(modelName) {
  return COREML_MODEL_CATALOG[modelName] || null;
}

function getCoreMlModelDir(modelDir) {
  return path.join(modelDir, COREML_SUBDIR);
}

function hasCoreMlEntry(coreMlDir, entry) {
  if (fs.existsSync(path.join(coreMlDir, entry))) return true;
  // Compiled .mlmodelc satisfies a .mlpackage requirement (and vice versa for bundles).
  if (entry.endsWith(".mlpackage")) {
    const compiled = entry.replace(/\.mlpackage$/, ".mlmodelc");
    return fs.existsSync(path.join(coreMlDir, compiled));
  }
  return false;
}

const DESKTOP_ONNX_MODEL_UPGRADES = {
  "openwhispr-ribbon-1": {
    replacesDownloadUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/ba14e13d579ab6c5966abcd178a82bf4487cad90/onnx/sherpa-onnx-ribbon-1-int8.tar.bz2",
    downloadUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/54e728bc1eaa755c71c825240fd751088f534d08/onnx/sherpa-onnx-ribbon-1-clean-hybrid-int8.tar.bz2",
    extractDir: "sherpa-onnx-ribbon-1-clean-hybrid-int8",
    manifestArtifact: "clean_hybrid_int8",
    sha256: "a54417bd25b97572cf54699f306ad8e3cbddd0d3fb33dbc5ef271eb912e9e44e",
    expectedSizeBytes: 508_476_137,
    manifestUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/54e728bc1eaa755c71c825240fd751088f534d08/config.json",
  },
};

function isSha256Hex(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function readInstallReceiptSha256(dirPath) {
  try {
    const raw = fs.readFileSync(path.join(dirPath, INSTALL_RECEIPT_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return isSha256Hex(parsed?.sha256) ? parsed.sha256 : null;
  } catch {
    return null;
  }
}

function readManifestSidecarSha256(modelDir, { coreMlArtifact = null, onnxArtifact = null } = {}) {
  try {
    const raw = fs.readFileSync(path.join(modelDir, "download-manifest.json"), "utf8");
    const parsed = JSON.parse(raw);
    const entry = coreMlArtifact
      ? parsed?.artifacts?.coreml?.[coreMlArtifact]
      : onnxArtifact
        ? parsed?.artifacts?.onnx?.[onnxArtifact]
        : parsed;
    return isSha256Hex(entry?.archive_sha256) ? entry.archive_sha256 : null;
  } catch {
    return null;
  }
}

function isCoreMlBundleDownloaded(modelName, modelDir) {
  const spec = getCoreMlModelSpec(modelName);
  if (!spec) return false;
  const coreMlDir = getCoreMlModelDir(modelDir);
  if (!fs.existsSync(coreMlDir)) return false;
  return spec.requiredEntries.every((entry) => hasCoreMlEntry(coreMlDir, entry));
}

function readInstalledCoreMlSha256(modelName, modelDir) {
  const spec = getCoreMlModelSpec(modelName);
  if (!spec) return null;
  return (
    readInstallReceiptSha256(getCoreMlModelDir(modelDir)) ||
    (spec.manifestArtifact
      ? readManifestSidecarSha256(modelDir, { coreMlArtifact: spec.manifestArtifact })
      : null)
  );
}

function needsCoreMlBundleUpgrade(modelName, modelDir) {
  const spec = getCoreMlModelSpec(modelName);
  if (!spec?.sha256 || !isCoreMlBundleDownloaded(modelName, modelDir)) return false;
  return readInstalledCoreMlSha256(modelName, modelDir) !== spec.sha256;
}

function readInstalledOnnxSha256(modelDir, onnxArtifact = null) {
  return (
    readInstallReceiptSha256(modelDir) ||
    readManifestSidecarSha256(modelDir, { onnxArtifact }) ||
    (onnxArtifact ? readManifestSidecarSha256(modelDir) : null)
  );
}

module.exports = {
  COREML_SUBDIR,
  INSTALL_RECEIPT_FILE,
  COREML_MODEL_CATALOG,
  DESKTOP_ONNX_MODEL_UPGRADES,
  isAppleSiliconMac,
  getCoreMlModelSpec,
  getCoreMlModelDir,
  isCoreMlBundleDownloaded,
  readInstallReceiptSha256,
  readInstalledCoreMlSha256,
  needsCoreMlBundleUpgrade,
  readInstalledOnnxSha256,
};
