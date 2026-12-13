const GpuBinaryManager = require("./gpuBinaryManager");
const { LLAMA_CPP_TAG } = require("./llamaCppRelease");

const BIN_SUBDIR = "llama-vulkan";

// Pinned sha256 and archive sizes per tested llama.cpp tag; custom LLAMA_CPP_VERSION
// overrides without an entry fall back to the GitHub Releases API + API digest.
const EXPECTED_DIGESTS = {
  b12110: {
    "llama-b12110-bin-win-vulkan-x64.zip":
      "9732a5e48887ca54d0bfe4af4324dc85fd56cd8cda19b52df3542fa6ebe6874f",
    "llama-b12110-bin-ubuntu-vulkan-x64.tar.gz":
      "a5d741940956ec62e8783aee7e5a4c7c761af867d6f027c3277a51e1a3ac59b0",
  },
};

const EXPECTED_SIZES = {
  b12110: {
    "llama-b12110-bin-win-vulkan-x64.zip": 37_661_146,
    "llama-b12110-bin-ubuntu-vulkan-x64.tar.gz": 35_858_360,
  },
};

class LlamaVulkanManager extends GpuBinaryManager {
  constructor() {
    const pinnedDigests = EXPECTED_DIGESTS[LLAMA_CPP_TAG];
    super({
      name: "Vulkan llama",
      dirName: BIN_SUBDIR,
      releaseUrl: `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${LLAMA_CPP_TAG}`,
      expectedDigests: pinnedDigests,
      expectedSizes: EXPECTED_SIZES[LLAMA_CPP_TAG],
      assets: {
        "win32-x64": {
          ...(pinnedDigests ? { assetName: `llama-${LLAMA_CPP_TAG}-bin-win-vulkan-x64.zip` } : {}),
          assetPattern: /^llama-.*-bin-win-vulkan-x64\.zip$/,
          binaryName: "llama-server.exe",
          outputName: "llama-server-vulkan.exe",
          libPattern: /\.dll$/i,
        },
        "linux-x64": {
          ...(pinnedDigests
            ? { assetName: `llama-${LLAMA_CPP_TAG}-bin-ubuntu-vulkan-x64.tar.gz` }
            : {}),
          assetPattern: /^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/,
          binaryName: "llama-server",
          outputName: "llama-server-vulkan",
          libPattern: /\.so(\.\d+)*$/,
        },
      },
    });
  }

  async download(onProgress) {
    try {
      await super.download(onProgress);
      return { success: true };
    } catch (error) {
      if (error.isAbort) return { success: false, cancelled: true };
      throw error;
    }
  }

  async deleteBinary() {
    // llama-server tries the next backend whenever this pack can't start, so
    // leftover files never block inference; the result stays as it was
    const { deletedCount } = await this.delete();
    return { success: true, deletedCount };
  }
}

module.exports = LlamaVulkanManager;
module.exports.BIN_SUBDIR = BIN_SUBDIR;
