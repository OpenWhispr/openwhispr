const MAX_MANIFEST_BYTES = 65536;
const SUPPORTED_ENCODINGS = new Set(["raw", "byte-shuffle-gzip-v1"]);
const SHA256_RE = /^[a-f0-9]{64}$/;

const bundleFiles = [
  "cache_init/model.onnx",
  "cache_init/model.onnx.data",
  "decoder/model.onnx",
  "decoder/model.onnx.data",
  "encoder/model.onnx",
  "encoder/model.onnx.data",
  "frontend.f32",
  "tokenizer.json",
];

// Files required inside an installed model directory on disk.
const files = ["manifest.json", ...bundleFiles];

function isSafeRelativePath(value) {
  if (typeof value !== "string" || !value || value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  const parts = value.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function unwrapCohereOnnxManifest(parsed) {
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    parsed.onnx_bundle &&
    typeof parsed.onnx_bundle === "object" &&
    !Array.isArray(parsed.onnx_bundle)
  ) {
    return {
      ...parsed.onnx_bundle,
      ...(parsed.decoder_config &&
      typeof parsed.decoder_config === "object" &&
      !Array.isArray(parsed.decoder_config)
        ? { decoder_config: parsed.decoder_config }
        : {}),
    };
  }
  return parsed;
}

function parseCohereOnnxManifest(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid Cohere ONNX bundle manifest JSON");
  }
  const manifest = unwrapCohereOnnxManifest(parsed);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Invalid Cohere ONNX bundle manifest");
  }
  if (
    manifest.schema_version !== 1 ||
    manifest.architecture !== "encoder-cached-decoder" ||
    manifest.storage_block_bytes !== 1048576
  ) {
    throw new Error("Unsupported Cohere ONNX bundle manifest version or layout");
  }
  if (
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files) ||
    !manifest.prompts ||
    typeof manifest.prompts !== "object" ||
    !Array.isArray(manifest.prompts?.auto?.clean) ||
    !Number.isSafeInteger(manifest.eos_token_id) ||
    !Number.isSafeInteger(manifest.max_length) ||
    manifest.max_length <= 0
  ) {
    throw new Error("Incomplete Cohere ONNX bundle manifest");
  }

  const remaining = new Set(bundleFiles);
  const entries = [];
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (
      !isSafeRelativePath(name) ||
      !remaining.delete(name) ||
      !entry ||
      typeof entry !== "object" ||
      !isSafeRelativePath(entry.asset) ||
      !SUPPORTED_ENCODINGS.has(entry.encoding) ||
      !SHA256_RE.test(entry.sha256) ||
      !SHA256_RE.test(entry.asset_sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      !Number.isSafeInteger(entry.asset_bytes) ||
      entry.asset_bytes <= 0
    ) {
      throw new Error("Invalid Cohere ONNX bundle manifest entry");
    }
    entries.push({
      name,
      asset: entry.asset,
      encoding: entry.encoding,
      bytes: entry.bytes,
      sha256: entry.sha256,
      assetBytes: entry.asset_bytes,
      assetSha256: entry.asset_sha256,
    });
  }
  if (remaining.size) {
    throw new Error("Incomplete Cohere ONNX bundle manifest");
  }

  return { manifest, entries };
}

module.exports = {
  MAX_MANIFEST_BYTES,
  bundleFiles,
  files,
  unwrapCohereOnnxManifest,
  parseCohereOnnxManifest,
};
