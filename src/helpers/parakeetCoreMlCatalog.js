const fs = require("fs");
const path = require("path");

// CoreML/ANE Parakeet & Orukeet artifact descriptors for macOS Apple Silicon (arm64).
// Kept separate from model-registry/registry/parakeet.json so older app versions'
// strict Zod schemas continue passing model-registry:verify untouched.
const COREML_SUBDIR = "coreml";

const COREML_MODEL_CATALOG = {
  "openwhispr-ribbon-1": {
    kind: "zip",
    archiveUrl:
      "https://huggingface.co/OpenWhispr/ribbon-1/resolve/ba14e13d579ab6c5966abcd178a82bf4487cad90/coreml/openwhispr-ribbon-1-coreml.zip",
    sha256: "7b543746c1877056b2f9e1ea4c89febb7f68a75bd50ed5211d57f68bd212ba72",
    archiveRoot: "openwhispr-ribbon-1-coreml",
    manifestArtifact: "verbatim",
    expectedSizeBytes: 556_001_729,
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

function isAppleSiliconMac(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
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

function isCoreMlBundleDownloaded(modelName, modelDir) {
  const spec = getCoreMlModelSpec(modelName);
  if (!spec) return false;
  const coreMlDir = getCoreMlModelDir(modelDir);
  if (!fs.existsSync(coreMlDir)) return false;
  return spec.requiredEntries.every((entry) => hasCoreMlEntry(coreMlDir, entry));
}

module.exports = {
  COREML_SUBDIR,
  COREML_MODEL_CATALOG,
  isAppleSiliconMac,
  getCoreMlModelSpec,
  getCoreMlModelDir,
  isCoreMlBundleDownloaded,
};
