// One tested llama.cpp build for the bundled CPU server and the Vulkan pack.
const LLAMA_CPP_TAG = process.env.LLAMA_CPP_VERSION || "b12110";

// The bundled llama-server and its ggml libraries live in bin/llama, never in
// bin itself: whisper-server's ggml_backend_load_all() loads every ggml-*
// library beside it, and a llama.cpp build of another ggml version crashes it.
const LLAMA_SERVER_BIN_SUBDIR = "llama";

// Pinned sha256 and archive sizes per tested upstream ggml-org/llama.cpp tag;
// kept in this zero-dependency module so CI workflows can read them without
// installing Electron or node_modules. Custom LLAMA_CPP_VERSION overrides
// without an entry fall back to the GitHub Releases API + API digest.
const LLAMA_VULKAN_EXPECTED_DIGESTS = {
  b12110: {
    "llama-b12110-bin-win-vulkan-x64.zip":
      "9732a5e48887ca54d0bfe4af4324dc85fd56cd8cda19b52df3542fa6ebe6874f",
    "llama-b12110-bin-ubuntu-vulkan-x64.tar.gz":
      "a5d741940956ec62e8783aee7e5a4c7c761af867d6f027c3277a51e1a3ac59b0",
  },
};

const LLAMA_VULKAN_EXPECTED_SIZES = {
  b12110: {
    "llama-b12110-bin-win-vulkan-x64.zip": 37_661_146,
    "llama-b12110-bin-ubuntu-vulkan-x64.tar.gz": 35_858_360,
  },
};

module.exports = {
  LLAMA_CPP_TAG,
  LLAMA_SERVER_BIN_SUBDIR,
  LLAMA_VULKAN_EXPECTED_DIGESTS,
  LLAMA_VULKAN_EXPECTED_SIZES,
};
