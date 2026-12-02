// One tested llama.cpp build for the bundled CPU server and the Vulkan pack.
const LLAMA_CPP_TAG = process.env.LLAMA_CPP_VERSION || "b12110";

// The bundled llama-server and its ggml libraries live in bin/llama, never in
// bin itself: whisper-server's ggml_backend_load_all() loads every ggml-*
// library beside it, and a llama.cpp build of another ggml version crashes it.
const LLAMA_SERVER_BIN_SUBDIR = "llama";

module.exports = { LLAMA_CPP_TAG, LLAMA_SERVER_BIN_SUBDIR };
