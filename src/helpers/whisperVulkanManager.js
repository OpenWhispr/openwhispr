const GpuBinaryManager = require("./gpuBinaryManager");
const { WHISPER_CPP_TAG, WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("./whisperCppRelease");

// Pinned so untested future binaries never auto-ship; bump together with the digests below
// sha256 per release tag; tags without an entry fall back to the API-reported digest
const EXPECTED_DIGESTS = {
  // Windows binary Authenticode-signed via Azure Artifact Signing
  "0.0.12": {
    "whisper-server-win32-x64-vulkan.zip":
      "ebec57131d71fa15049231acd9b8b71c8781429c441f4bff119e22698f2a16d1",
    "whisper-server-linux-x64-vulkan.zip":
      "998b5a5e84b97cfeeb1f393d7238e516cd55478223ff7f23519354592074c612",
  },
  // Same source as 0.0.10, rebuilt alongside the bundled Linux CUDA runtime
  "0.0.11": {
    "whisper-server-win32-x64-vulkan.zip":
      "24790f91e3ffb161f4c2c9d1f3f6e9d138a23898808d13741b6cdd8921258029",
    "whisper-server-linux-x64-vulkan.zip":
      "aa14ad4196ceedbc958366ea5957b1f0497c9999eeef78a4159baa04236af497",
  },
  // Adds app-local MSVC runtime DLLs to the Windows archive
  "0.0.10": {
    "whisper-server-win32-x64-vulkan.zip":
      "327b76fb88dd6a71fe981a68d8fcf52c61b37577b5e2b71ac1849e653a4a7766",
    "whisper-server-linux-x64-vulkan.zip":
      "7bcd8b226cae9b0384613ce315fd8afab533fbdc5c3731343a09de8693eca203",
  },
  // Same source as 0.0.8, rebuilt alongside the Pascal CUDA kernels
  "0.0.9": {
    "whisper-server-win32-x64-vulkan.zip":
      "6f33424d111036c18a9c5d2c0c09c67f458f48fa3c86553f875bca23ae11014d",
    "whisper-server-linux-x64-vulkan.zip":
      "02ddc850715421ff92940d5b4589cce95e3dec1906a134d3d0c809065f47fb5d",
  },
  "0.0.8": {
    "whisper-server-win32-x64-vulkan.zip":
      "d5f6188bb6561e66a9b7886ca0448d5927cb9713a02d311b87a20e33eb038222",
    "whisper-server-linux-x64-vulkan.zip":
      "6e3e355dff3a1e96550d63445dc1ba4a881c2e63fe93be6a4f5ed946a204be27",
  },
};

const EXPECTED_SIZES = {
  "0.0.12": {
    "whisper-server-win32-x64-vulkan.zip": 23_668_556,
    "whisper-server-linux-x64-vulkan.zip": 24_013_076,
  },
};

const BIN_SUBDIR = "whisper-vulkan";

// Linux is statically linked; Windows still needs the app-local MSVC runtime
class WhisperVulkanManager extends GpuBinaryManager {
  constructor() {
    super({
      name: "Vulkan whisper",
      dirName: BIN_SUBDIR,
      releaseUrl: `https://api.github.com/repos/OpenWhispr/whisper.cpp/releases/tags/${WHISPER_CPP_TAG}`,
      expectedDigests: EXPECTED_DIGESTS[WHISPER_CPP_TAG],
      expectedSizes: EXPECTED_SIZES[WHISPER_CPP_TAG],
      assets: {
        "win32-x64": {
          assetName: "whisper-server-win32-x64-vulkan.zip",
          binaryName: "whisper-server-win32-x64-vulkan.exe",
          outputName: "whisper-server-win32-x64-vulkan.exe",
          libPattern: /\.dll$/i,
          requiredLibraries: WINDOWS_MSVC_RUNTIME_LIBRARIES,
        },
        "linux-x64": {
          assetName: "whisper-server-linux-x64-vulkan.zip",
          binaryName: "whisper-server-linux-x64-vulkan",
          outputName: "whisper-server-linux-x64-vulkan",
        },
      },
    });
  }
}

module.exports = WhisperVulkanManager;
module.exports.BIN_SUBDIR = BIN_SUBDIR;
