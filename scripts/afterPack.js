// electron-builder afterPack hook
//
// Runs after electron-builder assembles the output directory but before the
// DMG is created. Operates only on the output directory — never touches
// source node_modules/.
//
// 1. Strips non-target platform/arch binaries from onnxruntime-node
//    (saves 150–180 MB per build).
// 2. Fails the build if required files (ffmpeg-static, the onnx worker
//    script) are missing from app.asar.unpacked/.
// 3. Fails the build if a ggml library sits beside whisper-server in bin/.
// 4. Registers the loose Mach-O files under Contents/Resources for signing.

const fs = require("fs");
const path = require("path");
const { Arch } = require("app-builder-lib");

// ---------------------------------------------------------------------------
// macOS resource binary signing
// ---------------------------------------------------------------------------

function resolveAppPath(context) {
  if (context.electronPlatformName !== "darwin") {
    return context.appOutDir;
  }

  if (context.appOutDir.endsWith(".app")) {
    return context.appOutDir;
  }

  return path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
}

function resolveResourcesDir(context) {
  return context.electronPlatformName === "darwin"
    ? path.join(resolveAppPath(context), "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
}

function collectFiles(rootDir, skipDirs = new Set()) {
  if (!fs.existsSync(rootDir)) {
    return [];
  }

  const files = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (skipDirs.has(fullPath)) continue;
        queue.push(fullPath);
        continue;
      }

      if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

function collectFrameworks(rootDir) {
  if (!fs.existsSync(rootDir)) return [];

  const out = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.name.endsWith(".framework")) {
        out.push(fullPath);
        // Don't descend into a framework — the bundle is signed as a unit.
        continue;
      }
      queue.push(fullPath);
    }
  }

  return out;
}

const MACH_O_MAGICS = new Set([
  0xfeedface, // MH_MAGIC (32-bit BE)
  0xcefaedfe, // MH_CIGAM (32-bit LE)
  0xfeedfacf, // MH_MAGIC_64 (64-bit BE)
  0xcffaedfe, // MH_CIGAM_64 (64-bit LE)
]);
const FAT_MAGICS = new Set([0xcafebabe, 0xbebafeca]);

function isMachOBinary(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, header, 0, 8, 0);
    if (bytesRead < 4) return false;
    const magic = header.readUInt32BE(0);
    if (MACH_O_MAGICS.has(magic)) return true;
    if (FAT_MAGICS.has(magic) && bytesRead >= 8) {
      // Distinguish universal Mach-O fat binaries from Java .class files (also 0xcafebabe):
      // fat binaries have a small nfat_arch count (1..20), whereas Java class files have
      // minor/major version >= 45 in bytes 4..7.
      const nfatArch = magic === 0xcafebabe ? header.readUInt32BE(4) : header.readUInt32LE(4);
      return nfatArch >= 1 && nfatArch <= 20;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function registerMacResourceBinariesForSigning(context) {
  if (context.electronPlatformName !== "darwin") {
    return;
  }

  const resourcesDir = resolveResourcesDir(context);
  const frameworks = collectFrameworks(resourcesDir);
  const skipDirs = new Set(frameworks);
  const machOFiles = collectFiles(resourcesDir, skipDirs).filter(isMachOBinary);
  const toRegister = [...frameworks, ...machOFiles];

  if (toRegister.length === 0) {
    return;
  }

  const macConfig = context.packager.platformSpecificBuildOptions;
  const existingBinaries = Array.isArray(macConfig.binaries) ? macConfig.binaries : [];

  macConfig.binaries = [...new Set([...existingBinaries, ...toRegister])];

  console.log(
    `  afterPack: registered ${frameworks.length} framework(s) and ${machOFiles.length} loose Mach-O file(s) under Contents/Resources for signing`
  );
}

// ---------------------------------------------------------------------------
// onnxruntime-node binary stripping
// ---------------------------------------------------------------------------

function stripOnnxruntimeBinaries(context) {
  const platform = context.electronPlatformName;
  const archName = Arch[context.arch]; // x64 | arm64 | ia32 | universal

  // Resolve the resources directory inside the packed output
  const resourcesDir = resolveResourcesDir(context);

  const onnxBinDir = path.join(
    resourcesDir,
    "app.asar.unpacked",
    "node_modules",
    "onnxruntime-node",
    "bin",
    "napi-v6"
  );

  if (!fs.existsSync(onnxBinDir)) return;

  // For universal macOS builds keep both arm64 and x64 under darwin/
  const keepArchs = archName === "universal" ? ["arm64", "x64"] : [archName];

  const platformDirs = fs.readdirSync(onnxBinDir);
  let totalRemoved = 0;

  for (const dir of platformDirs) {
    const fullPath = path.join(onnxBinDir, dir);
    if (!fs.statSync(fullPath).isDirectory()) continue;

    if (dir !== platform) {
      // Wrong platform — remove entirely
      fs.rmSync(fullPath, { recursive: true, force: true });
      totalRemoved++;
      continue;
    }

    // Right platform — strip non-target architectures
    const archDirs = fs.readdirSync(fullPath);
    for (const arch of archDirs) {
      const archPath = path.join(fullPath, arch);
      if (!fs.statSync(archPath).isDirectory()) continue;
      if (!keepArchs.includes(arch)) {
        fs.rmSync(archPath, { recursive: true, force: true });
        totalRemoved++;
      }
    }
  }

  if (totalRemoved > 0) {
    console.log(
      `  afterPack: stripped ${totalRemoved} non-target onnxruntime-node directories (keeping ${platform}/${keepArchs.join(",")})`
    );
  }
}

function verifyMeetingAecHelper(context) {
  const platform = context.electronPlatformName;
  const archName = Arch[context.arch];

  if (platform !== "darwin") {
    return;
  }

  const binaryName = `meeting-aec-helper-${platform}-${archName}`;
  const resourcesDir = resolveResourcesDir(context);
  const binaryPath = path.join(resourcesDir, "bin", binaryName);

  if (!fs.existsSync(binaryPath)) {
    console.warn(`  afterPack: missing optional meeting AEC helper (${binaryName})`);
    return;
  }

  fs.chmodSync(binaryPath, 0o755);
}

// whisper-server's ggml_backend_load_all() loads every ggml library in its own
// folder, and llama.cpp's are built against another ggml version, so they
// belong in bin/llama (download-llama-server.js).
const GGML_LIBRARY = /^libggml.*\.dylib$/i;

function verifyNoGgmlBesideWhisperServer(binDir) {
  if (!fs.existsSync(binDir)) return;
  const strays = fs.readdirSync(binDir).filter((name) => GGML_LIBRARY.test(name));
  if (strays.length > 0) {
    throw new Error(
      `afterPack: ${strays.join(", ")} must not ship in ${binDir} — whisper-server loads every ggml library beside it and crashes on another build's; run npm run download:llama-server to move llama.cpp into bin/llama`
    );
  }
}

function verifyUnpackedBinaries(context) {
  const unpackedDir = path.join(resolveResourcesDir(context), "app.asar.unpacked");
  const unpackedModulesDir = path.join(unpackedDir, "node_modules");

  const ffmpegPath = path.join(unpackedModulesDir, "ffmpeg-static", "ffmpeg");
  if (!fs.existsSync(ffmpegPath)) {
    throw new Error(
      `afterPack: missing ${ffmpegPath} — ffmpeg-static was not unpacked from app.asar (asarUnpack/packaging failure); the packed app cannot spawn FFmpeg`
    );
  }

  const onnxWorkerPath = path.join(unpackedDir, "src", "workers", "onnxWorker.js");
  if (!fs.existsSync(onnxWorkerPath)) {
    throw new Error(
      `afterPack: missing ${onnxWorkerPath} — src/workers was not unpacked from app.asar (asarUnpack/packaging failure); the ONNX utility process would crash-loop in the packed app`
    );
  }

  console.log("  afterPack: verified unpacked bundled binaries");
}

// ---------------------------------------------------------------------------
// Model catalog pin
// ---------------------------------------------------------------------------

// Only release.yml pins the signed publication of the bundled catalog. Any other build
// bundles it as version 0, which every cached publication overrides, even an older one.
function verifyRegistryPinned(argv, metadata, env = process.env) {
  if (metadata.publicationCommit) return;
  const index = argv.findIndex(
    (arg) => arg === "--publish" || arg === "-p" || arg.startsWith("--publish=")
  );
  const policy = index === -1 ? null : (argv[index].split("=")[1] ?? argv[index + 1]);
  if ((policy && policy !== "never") || env?.REQUIRE_PINNED_REGISTRY === "1") {
    throw new Error(
      "afterPack: this build publishes but bundles model catalog version 0. Run `npm run model-registry:pin-release` first."
    );
  }
  console.warn(
    "  afterPack: model catalog not pinned (version 0); fine for testing, not for release"
  );
}

// ---------------------------------------------------------------------------
// Main hook
// ---------------------------------------------------------------------------

exports.default = async function (context) {
  verifyRegistryPinned(process.argv, require("../src/models/registryMetadata.json"));
  stripOnnxruntimeBinaries(context);
  verifyMeetingAecHelper(context);
  verifyUnpackedBinaries(context);
  verifyNoGgmlBesideWhisperServer(path.join(resolveResourcesDir(context), "bin"));
  registerMacResourceBinariesForSigning(context);
};

exports.verifyNoGgmlBesideWhisperServer = verifyNoGgmlBesideWhisperServer;
exports.verifyRegistryPinned = verifyRegistryPinned;
