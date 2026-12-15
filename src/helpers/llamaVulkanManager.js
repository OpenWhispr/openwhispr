const GpuBinaryManager = require("./gpuBinaryManager");
const { LLAMA_CPP_TAG } = require("./llamaCppRelease");

const BIN_SUBDIR = "llama-vulkan";
const SIGNED_WINDOWS_REPO = "OpenWhispr/openwhispr";

// Pinned sha256 and archive sizes per tested upstream ggml-org/llama.cpp tag;
// custom LLAMA_CPP_VERSION overrides without an entry fall back to the GitHub
// Releases API + API digest.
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

// Authenticode-signed Windows Vulkan packs published by
// .github/workflows/sign-llama-vulkan-windows.yml on OpenWhispr/openwhispr so
// Smart App Control allows llama-server-vulkan.exe and its DLLs to run (#3822).
// Entries are pinned here once the signing workflow publishes each tag.
const SIGNED_WINDOWS_PACKS = {};

class LlamaVulkanManager extends GpuBinaryManager {
  constructor({ tag = LLAMA_CPP_TAG, signedWindowsPacks = SIGNED_WINDOWS_PACKS } = {}) {
    const signedWin = signedWindowsPacks[tag];
    const upstreamDigests = EXPECTED_DIGESTS[tag];
    const upstreamSizes = EXPECTED_SIZES[tag];

    const expectedDigests =
      upstreamDigests || signedWin
        ? {
            ...upstreamDigests,
            ...(signedWin ? { [signedWin.assetName]: signedWin.sha256 } : {}),
          }
        : undefined;

    const expectedSizes =
      upstreamSizes || signedWin
        ? {
            ...upstreamSizes,
            ...(signedWin ? { [signedWin.assetName]: signedWin.size } : {}),
          }
        : undefined;

    const winAsset = signedWin
      ? {
          releaseUrl: `https://api.github.com/repos/${SIGNED_WINDOWS_REPO}/releases/tags/${signedWin.tag}`,
          assetName: signedWin.assetName,
          assetPattern: /^llama-.*-bin-win-vulkan-x64-signed\.zip$/,
          binaryName: "llama-server.exe",
          outputName: "llama-server-vulkan.exe",
          libPattern: /\.dll$/i,
        }
      : {
          ...(upstreamDigests ? { assetName: `llama-${tag}-bin-win-vulkan-x64.zip` } : {}),
          assetPattern: /^llama-.*-bin-win-vulkan-x64\.zip$/,
          binaryName: "llama-server.exe",
          outputName: "llama-server-vulkan.exe",
          libPattern: /\.dll$/i,
        };

    super({
      name: "Vulkan llama",
      dirName: BIN_SUBDIR,
      releaseUrl: `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${tag}`,
      expectedDigests,
      expectedSizes,
      assets: {
        "win32-x64": winAsset,
        "linux-x64": {
          ...(upstreamDigests ? { assetName: `llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz` } : {}),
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
module.exports.EXPECTED_DIGESTS = EXPECTED_DIGESTS;
module.exports.SIGNED_WINDOWS_PACKS = SIGNED_WINDOWS_PACKS;
