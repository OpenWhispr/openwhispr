#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const {
  copyLibraries,
  downloadFile,
  extractArchive,
  fetchLatestRelease,
  findBinaryInDir,
  parseArgs,
  setExecutable,
  cleanupFiles,
} = require("./lib/download-utils");
const { LLAMA_CPP_TAG, LLAMA_SERVER_BIN_SUBDIR } = require("../src/helpers/llamaCppRelease");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("../src/helpers/whisperCppRelease");

const LLAMA_CPP_REPO = "ggml-org/llama.cpp";

const BINARIES = {
  "darwin-arm64": {
    platformArch: "darwin-arm64",
    assetPattern: /^llama-.*-bin-macos-arm64\.tar\.gz$/,
    binaryPath: "build/bin/llama-server",
    outputName: "llama-server-darwin-arm64",
    libPattern: "*.dylib",
  },
  "darwin-x64": {
    platformArch: "darwin-x64",
    assetPattern: /^llama-.*-bin-macos-x64\.tar\.gz$/,
    binaryPath: "build/bin/llama-server",
    outputName: "llama-server-darwin-x64",
    libPattern: "*.dylib",
  },
  "win32-x64-cpu": {
    platformArch: "win32-x64",
    assetPattern: /^llama-.*-bin-win-cpu-x64\.zip$/,
    binaryPath: "build/bin/llama-server.exe",
    outputName: "llama-server-win32-x64-cpu.exe",
    libPattern: "*.dll",
    // llama.cpp's DLLs link the MSVC runtime but the archive doesn't ship it.
    // download-whisper-cpp.js puts a copy in bin, which isn't on llama-server's
    // DLL search path, and a PC without the VC++ redistributable has none in System32
    runtimeLibraries: WINDOWS_MSVC_RUNTIME_LIBRARIES,
  },
  "linux-x64-cpu": {
    platformArch: "linux-x64",
    assetPattern: /^llama-.*-bin-ubuntu-x64\.tar\.gz$/,
    binaryPath: "build/bin/llama-server",
    outputName: "llama-server-linux-x64-cpu",
    libPattern: "*.so*",
  },
};

const BIN_DIR = path.join(__dirname, "..", "resources", "bin");
const LLAMA_DIR = path.join(BIN_DIR, LLAMA_SERVER_BIN_SUBDIR);

// Builds before LLAMA_SERVER_BIN_SUBDIR put llama.cpp's files in bin itself,
// where whisper-server loads them; a checkout or cache from then still has them.
const LEGACY_BIN_FILE = /^(lib)?(ggml|llama|mtmd)([-.]|$)|^libomp(140\.x86_64)?\.dll$/i;

// llama.cpp release archives ship shared impl libraries for every CLI tool
// (bench, cli, completion, fit-params, perplexity, quantize). OpenWhispr only
// spawns llama-server, so excluding the others shrinks bundles and signing time.
const UNUSED_LLAMA_IMPL_LIBRARY =
  /^(lib)?llama-(?!server-impl\b|common\b)[\w-]+-impl\.(dll|dylib|so(\.\d+)*)$/i;

function isRequiredLlamaLibrary(fileName) {
  return !UNUSED_LLAMA_IMPL_LIBRARY.test(fileName);
}

function removeUnusedLlamaLibraries(llamaDir = LLAMA_DIR) {
  if (!fs.existsSync(llamaDir)) return [];
  const removed = [];
  for (const entry of fs.readdirSync(llamaDir, { withFileTypes: true })) {
    if (entry.isDirectory() || isRequiredLlamaLibrary(entry.name)) continue;
    fs.unlinkSync(path.join(llamaDir, entry.name));
    removed.push(entry.name);
    console.log(`  Removed unused llama.cpp CLI library ${entry.name}`);
  }
  return removed;
}

function removeLegacyBinFiles(binDir = BIN_DIR) {
  for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
    if (entry.isDirectory() || !LEGACY_BIN_FILE.test(entry.name)) continue;
    fs.unlinkSync(path.join(binDir, entry.name));
    console.log(
      `  Removed ${entry.name} from bin (llama.cpp now lives in bin/${LLAMA_SERVER_BIN_SUBDIR})`
    );
  }
}

function copyRuntimeLibraries(config, binDir = BIN_DIR, llamaDir = LLAMA_DIR) {
  const missing = [];
  for (const library of config.runtimeLibraries || []) {
    const source = path.join(binDir, library);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(llamaDir, library));
    else missing.push(library);
  }
  return missing;
}

let cachedRelease = null;

async function getRelease() {
  if (cachedRelease) return cachedRelease;
  cachedRelease = await fetchLatestRelease(LLAMA_CPP_REPO, { tag: LLAMA_CPP_TAG });
  return cachedRelease;
}

function findAsset(release, pattern) {
  return release?.assets?.find((a) => pattern.test(a.name));
}

async function downloadBinary(key, config, getReleaseFn, isForce = false) {
  if (!config) {
    console.log(`  ${key}: Not supported`);
    return false;
  }

  const missingRuntime = copyRuntimeLibraries(config);
  if (missingRuntime.length > 0) {
    console.error(
      `  ${key}: ${missingRuntime.join(", ")} missing from ${BIN_DIR}; run node scripts/download-whisper-cpp.js --current --platform ${config.platformArch.replace("-", " --arch ")} first`
    );
    return false;
  }

  const outputPath = path.join(LLAMA_DIR, config.outputName);

  if (fs.existsSync(outputPath) && !isForce) {
    console.log(`  ${key}: Already exists (use --force to re-download)`);
    return true;
  }

  const release = typeof getReleaseFn === "function" ? await getReleaseFn() : getReleaseFn;
  if (!release) {
    console.error(`[llama-server] Could not fetch release from ${LLAMA_CPP_REPO}`);
    console.log(`\nMake sure release exists: https://github.com/${LLAMA_CPP_REPO}/releases`);
    return false;
  }

  const asset = findAsset(release, config.assetPattern);
  if (!asset) {
    console.error(`  ${key}: No matching asset found for pattern ${config.assetPattern}`);
    return false;
  }

  console.log(`  ${key}: Downloading from ${asset.url}`);

  const zipPath = path.join(BIN_DIR, asset.name);

  try {
    await downloadFile(asset.url, zipPath);

    const extractDir = path.join(BIN_DIR, `temp-llama-${key}`);
    fs.mkdirSync(extractDir, { recursive: true });
    await extractArchive(zipPath, extractDir);

    const binaryName = path.basename(config.binaryPath);
    let binaryPath = path.join(extractDir, config.binaryPath);

    if (!fs.existsSync(binaryPath)) {
      binaryPath = findBinaryInDir(extractDir, binaryName);
    }

    if (binaryPath && fs.existsSync(binaryPath)) {
      fs.copyFileSync(binaryPath, outputPath);
      setExecutable(outputPath);
      console.log(`  ${key}: Extracted to ${config.outputName}`);

      if (config.libPattern) {
        for (const libName of copyLibraries(extractDir, LLAMA_DIR, config.libPattern, {
          filter: isRequiredLlamaLibrary,
        })) {
          console.log(`  ${key}: Copied library ${libName}`);
        }
      }
    } else {
      console.error(`  ${key}: Binary '${binaryName}' not found in archive`);
      return false;
    }

    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    return true;
  } catch (error) {
    console.error(`  ${key}: Failed - ${error.message}`);
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    return false;
  }
}

function getEntriesForPlatformArch(platformArch) {
  return Object.entries(BINARIES).filter(([, config]) => config.platformArch === platformArch);
}

async function main() {
  console.log(`\n[llama-server] Using pinned version: ${LLAMA_CPP_TAG}`);
  // Before the network, so an offline run still clears what crashes whisper-server
  fs.mkdirSync(LLAMA_DIR, { recursive: true });
  removeLegacyBinFiles();
  removeUnusedLlamaLibraries();

  console.log(`\nDownloading llama-server binaries (${LLAMA_CPP_TAG})...\n`);

  const args = parseArgs();

  if (args.isCurrent) {
    const entries = getEntriesForPlatformArch(args.platformArch);

    if (entries.length === 0) {
      console.error(`Unsupported platform/arch: ${args.platformArch}`);
      process.exitCode = 1;
      return;
    }

    console.log(`Downloading for target platform (${args.platformArch}):`);

    for (const [key, config] of entries) {
      const ok = await downloadBinary(key, config, getRelease, args.isForce);
      if (!ok && config.optional) {
        console.warn(`  ${key}: Skipping optional variant`);
      } else if (!ok) {
        console.error(`Failed to download binaries for ${key}`);
        process.exitCode = 1;
        return;
      }
    }

    if (args.shouldCleanup) {
      cleanupFiles(LLAMA_DIR, "llama-server", `llama-server-${args.platformArch}`);
    }
  } else {
    console.log("Downloading binaries for all platforms:");
    for (const [key, config] of Object.entries(BINARIES)) {
      const ok = await downloadBinary(key, config, getRelease, args.isForce);
      if (!ok && config.optional) {
        console.warn(`  ${key}: Skipping optional variant`);
      }
    }
  }

  console.log("\n---");

  const files = fs.readdirSync(LLAMA_DIR).filter((f) => f.startsWith("llama-server"));
  if (files.length > 0) {
    console.log("Available llama-server binaries:\n");
    files.forEach((f) => {
      const stats = fs.statSync(path.join(LLAMA_DIR, f));
      console.log(`  - ${f} (${Math.round(stats.size / 1024 / 1024)}MB)`);
    });
  } else {
    console.log("No binaries downloaded yet.");
    console.log(`\nMake sure release exists: https://github.com/${LLAMA_CPP_REPO}/releases`);
  }
}

if (require.main === module) {
  main().catch(console.error);
}

module.exports = {
  BINARIES,
  copyRuntimeLibraries,
  isRequiredLlamaLibrary,
  removeLegacyBinFiles,
  removeUnusedLlamaLibraries,
};
