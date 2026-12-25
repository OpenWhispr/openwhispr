const fs = require("fs");
const path = require("path");
const GpuBinaryManager = require("./gpuBinaryManager");
const {
  LLAMA_CPP_TAG,
  LLAMA_VULKAN_EXPECTED_DIGESTS,
  LLAMA_VULKAN_EXPECTED_SIZES,
} = require("./llamaCppRelease");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("./whisperCppRelease");

const BIN_SUBDIR = "llama-vulkan";
const SIGNED_WINDOWS_REPO = "OpenWhispr/openwhispr";

const EXPECTED_DIGESTS = LLAMA_VULKAN_EXPECTED_DIGESTS;
const EXPECTED_SIZES = LLAMA_VULKAN_EXPECTED_SIZES;

// Authenticode-signed Windows Vulkan packs published by
// .github/workflows/sign-llama-vulkan-windows.yml on OpenWhispr/openwhispr so
// Smart App Control allows llama-server-vulkan.exe and its DLLs to run (#3822).
// Entries are pinned here once the signing workflow publishes each tag.
const SIGNED_WINDOWS_PACKS = {
  b12110: {
    tag: "llama-vulkan-b12110",
    assetName: "llama-b12110-bin-win-vulkan-x64-signed.zip",
    sha256: "1d0326d2a5fda816b4beb16b3327b80c61af8890e7a706112657698302354326",
    size: 33_034_479,
  },
};

function hasRequiredLlamaVulkanLibraries(
  binDir,
  {
    platform = process.platform,
    tag = LLAMA_CPP_TAG,
    signedWindowsPacks = SIGNED_WINDOWS_PACKS,
  } = {}
) {
  if (platform !== "win32" || !signedWindowsPacks[tag]) return true;
  return WINDOWS_MSVC_RUNTIME_LIBRARIES.every((lib) => fs.existsSync(path.join(binDir, lib)));
}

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
          requiredLibraries: WINDOWS_MSVC_RUNTIME_LIBRARIES,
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

  getStatus() {
    return {
      ...super.getStatus(),
      needsUpdate: this.needsUpdate(),
    };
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
    const { deletedCount, error } = await this.delete();
    if (error) {
      return { success: false, deletedCount, error, path: this.binDir };
    }
    return { success: true, deletedCount };
  }
}

module.exports = LlamaVulkanManager;
module.exports.BIN_SUBDIR = BIN_SUBDIR;
module.exports.EXPECTED_DIGESTS = EXPECTED_DIGESTS;
module.exports.SIGNED_WINDOWS_PACKS = SIGNED_WINDOWS_PACKS;
module.exports.hasRequiredLlamaVulkanLibraries = hasRequiredLlamaVulkanLibraries;
