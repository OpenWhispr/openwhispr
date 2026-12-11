const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const patches = require("./cohereDmlReshapes.json");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ORT's DML Reshape helper copies a -1 dimension literally when allowzero=1.
// The generated offsets only clear allowzero on shapes guaranteed to contain -1.
// Bind each patch to its exact input and output so other exports stay untouched.
async function createPatchedSession(ort, file, options, sourceHash, patch) {
  const graph = await fs.readFile(file);
  if (sha256(graph) !== sourceHash) throw new Error("Cohere DirectML graph checksum mismatch");
  for (const offset of patch.offsets) graph[offset] = 0;
  if (sha256(graph) !== patch.sha256) throw new Error("Invalid Cohere DirectML reshape patch");
  return ort.InferenceSession.create(graph, {
    ...options,
    extra: {
      ...options.extra,
      session: {
        ...options.extra?.session,
        model_external_initializers_file_folder_path: path.dirname(file),
      },
    },
  });
}

function createDirectMlSession(ort, file, options, sourceHash) {
  if (!Object.hasOwn(patches, sourceHash)) return ort.InferenceSession.create(file, options);
  return createPatchedSession(ort, file, options, sourceHash, patches[sourceHash]);
}

module.exports = { createDirectMlSession, createPatchedSession };
