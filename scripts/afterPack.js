// electron-builder afterPack hook
//
// Runs after electron-builder assembles the output directory but before the
// final installer (DMG/NSIS/AppImage) is created. Operates only on the output
// directory — never touches source node_modules/.
//
// 1. Strips non-target platform/arch binaries from onnxruntime-node
//    (saves 150–180 MB per build).
// 2. Wraps the Linux binary in a shell script that forces XWayland, reads
//    user flags from ~/.config/open-whispr-flags.conf, and falls back to
//    --no-sandbox where the Chromium sandbox cannot work (AppImage/tar.gz
//    on distros that restrict unprivileged user namespaces).
// 3. Fails the build if required binaries (ffmpeg-static, ps-list vendor exe,
//    onnx worker script) are missing from app.asar.unpacked/.
// 4. Fails the build if a ggml library sits beside whisper-server in bin/.

const fs = require("fs");
const path = require("path");
const { Arch } = require("app-builder-lib");
const { buildLinuxWrapperScript } = require("./lib/linux-launcher");
const { signWindowsNativeModules } = require("./lib/windows-signatures");
const {
  shouldVerifyLinuxSqliteBaseline,
  verifyLinuxSqliteBaseline,
} = require("./verify-linux-sqlite");
const {
  WINDOWS_ONNXRUNTIME_PRIVATE_NAME,
  WINDOWS_ONNXRUNTIME_UPSTREAM_NAME,
  privatizeOnnxRuntimeDir,
  verifyOnnxRuntimePrivatizedDir,
} = require("./download-sherpa-onnx");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("../src/helpers/whisperCppRelease");
const { LLAMA_SERVER_BIN_SUBDIR } = require("../src/helpers/llamaCppRelease");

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

// Extractors can materialize each version alias as another full Mach-O.
// Restore only same-directory aliases with identical bytes before signing.
function linkDuplicateLibraries(dir) {
  if (!fs.existsSync(dir)) return 0;
  const canonical = new Map();
  let saved = 0;
  const libraries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".dylib"))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { name } of libraries) {
    const match = /^(lib[\w-]+)(?:\.\d+)*\.dylib$/.exec(name);
    if (!match) continue;
    const fullPath = path.join(dir, name);
    const { size } = fs.statSync(fullPath);
    const key = match[1] + ":" + size;
    const original = canonical.get(key);
    if (!original) {
      canonical.set(key, name);
      continue;
    }
    if (!fs.readFileSync(fullPath).equals(fs.readFileSync(path.join(dir, original)))) continue;
    fs.unlinkSync(fullPath);
    fs.symlinkSync(original, fullPath);
    saved += size;
  }
  return saved;
}

function linkMacLibraries(context) {
  const root = resolveResourcesDir(context);
  let saved = linkDuplicateLibraries(path.join(root, "bin", LLAMA_SERVER_BIN_SUBDIR));
  for (const arch of ["arm64", "x64"]) {
    saved += linkDuplicateLibraries(
      path.join(
        root,
        "app.asar.unpacked",
        "node_modules",
        "onnxruntime-node",
        "bin",
        "napi-v6",
        "darwin",
        arch
      )
    );
  }
  if (saved) console.log(`  afterPack: linked ${saved} duplicate dylib bytes`);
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
  const platform = context.electronPlatformName; // darwin | linux | win32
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

// ---------------------------------------------------------------------------
// Linux XWayland wrapper
// ---------------------------------------------------------------------------

function wrapLinuxBinary(context) {
  if (context.electronPlatformName !== "linux") return;

  const appDir = context.appOutDir;
  const binaryName = context.packager.executableName;
  const binaryPath = path.join(appDir, binaryName);
  const realBinaryPath = path.join(appDir, binaryName + "-app");

  fs.renameSync(binaryPath, realBinaryPath);

  fs.writeFileSync(binaryPath, buildLinuxWrapperScript(binaryName), { mode: 0o755 });
}

function verifyMeetingAecHelper(context) {
  const platform = context.electronPlatformName;
  const archName = Arch[context.arch];

  if (!["darwin", "linux", "win32"].includes(platform)) {
    return;
  }

  const binaryName = `meeting-aec-helper-${platform}-${archName}${platform === "win32" ? ".exe" : ""}`;
  const resourcesDir = resolveResourcesDir(context);
  const binaryPath = path.join(resourcesDir, "bin", binaryName);

  if (!fs.existsSync(binaryPath)) {
    console.warn(`  afterPack: missing optional meeting AEC helper (${binaryName})`);
    return;
  }

  if (platform !== "win32") {
    fs.chmodSync(binaryPath, 0o755);
  }
}

// download-sherpa-onnx.js renames the bundled ONNX Runtime so the Windows
// loader can never resolve it to C:\Windows\System32\onnxruntime.dll (#2054).
// A stray onnxruntime.dll or a missing private DLL means that step was skipped
// (stale cache, older marker) and Parakeet would die at startup for the user.
function verifyWindowsOnnxRuntimePrivatized(binDir) {
  const strayPath = path.join(binDir, WINDOWS_ONNXRUNTIME_UPSTREAM_NAME);
  if (fs.existsSync(strayPath)) {
    throw new Error(
      `afterPack: ${WINDOWS_ONNXRUNTIME_UPSTREAM_NAME} must not ship (${strayPath}) — download-sherpa-onnx.js renames it to ${WINDOWS_ONNXRUNTIME_PRIVATE_NAME}; re-run the sherpa download with --force`
    );
  }
  const privatePath = path.join(binDir, WINDOWS_ONNXRUNTIME_PRIVATE_NAME);
  if (!fs.existsSync(privatePath)) {
    throw new Error(
      `afterPack: missing ${privatePath} — the bundled ONNX Runtime was not extracted and renamed; Parakeet would die at startup on Windows`
    );
  }
}

// compile:winkeys and download:windows-key-listener only warn when they can't
// produce the key listener, so without this check a build ships where Hold and
// modifier-only hotkeys (the default Control+Super) never fire (#2005).
function verifyWindowsKeyListener(binDir) {
  const listenerPath = path.join(binDir, "windows-key-listener.exe");
  if (!fs.existsSync(listenerPath)) {
    throw new Error(
      `afterPack: missing ${listenerPath} — run npm run compile:winkeys on Windows (compiles with MSVC, MinGW or Clang, or downloads the prebuilt binary); Push-to-Talk and modifier-only hotkeys would never fire on Windows`
    );
  }
}

// compile:winpaste and download:windows-fast-paste only warn as well. Without
// the helper every paste goes through PowerShell SendKeys, which is seconds
// slower and fails where App Control runs PowerShell in Constrained Language
// Mode; selection editing and the media key lose their native path too.
function verifyWindowsFastPaste(binDir) {
  const helperPath = path.join(binDir, "windows-fast-paste.exe");
  if (!fs.existsSync(helperPath)) {
    throw new Error(
      `afterPack: missing ${helperPath} — run npm run compile:winpaste on Windows (downloads the prebuilt binary, or compiles with MSVC, MinGW or Clang); Windows paste would fall back to PowerShell SendKeys`
    );
  }
}

function verifyWindowsAppLauncher(binDir) {
  const helperPath = path.join(binDir, "windows-app-launcher.exe");
  if (!fs.existsSync(helperPath)) {
    throw new Error(
      `afterPack: missing ${helperPath} — run npm run compile:win-app-launcher on Windows; Store/UWP and Start Menu app launching would be degraded`
    );
  }
}

function verifyWindowsDesktopAgent(binDir) {
  const helperPath = path.join(binDir, "windows-desktop-agent.exe");
  if (!fs.existsSync(helperPath)) {
    throw new Error(
      `afterPack: missing ${helperPath} — run npm run compile:win-desktop-agent on Windows; Windows desktop observation and actions would be unavailable`
    );
  }
}

function verifyMacDesktopHelper(binDir, binaryName, expectedArch, compileCmd) {
  const { verifyBinaryArch } = require("./lib/build-macos-swift-binary");
  const helperPath = path.join(binDir, binaryName);
  if (!fs.existsSync(helperPath)) {
    throw new Error(`afterPack: missing ${helperPath} — run ${compileCmd} before packaging macOS`);
  }
  if (expectedArch && !verifyBinaryArch(helperPath, expectedArch)) {
    throw new Error(
      `afterPack: ${helperPath} does not match target macOS arch "${expectedArch}" — rebuild with TARGET_ARCH=${expectedArch} ${compileCmd}`
    );
  }
}

function verifyLinuxDesktopAgent(binDir) {
  const helperPath = path.join(binDir, "linux-desktop-agent");
  if (!fs.existsSync(helperPath)) {
    throw new Error(
      `afterPack: missing ${helperPath} — run npm run compile:linux-desktop-agent on Linux; Linux desktop observation and actions would be unavailable`
    );
  }
}

// whisper-server's ggml_backend_load_all() loads every ggml library in its own
// folder. llama.cpp's, built against another ggml version, abort it at startup
// on Windows (1.12.1), so they belong in bin/llama (download-llama-server.js).
const GGML_LIBRARY = /^(lib)?ggml.*\.(dll|dylib|so(\.\d+)*)$/i;

function verifyNoGgmlBesideWhisperServer(binDir) {
  if (!fs.existsSync(binDir)) return;
  const strays = fs.readdirSync(binDir).filter((name) => GGML_LIBRARY.test(name));
  if (strays.length > 0) {
    throw new Error(
      `afterPack: ${strays.join(", ")} must not ship in ${binDir} — whisper-server loads every ggml library beside it and crashes on another build's; run npm run download:llama-server to move llama.cpp into bin/llama`
    );
  }
}

// llama.cpp's DLLs import the MSVC runtime, which its archive doesn't ship, and
// Windows only finds it beside the exe. Without it local AI dies at load on PCs
// without the VC++ redistributable.
function verifyWindowsLlamaRuntime(binDir) {
  const llamaDir = path.join(binDir, LLAMA_SERVER_BIN_SUBDIR);
  const missing = WINDOWS_MSVC_RUNTIME_LIBRARIES.filter(
    (library) => !fs.existsSync(path.join(llamaDir, library))
  );
  if (missing.length > 0) {
    throw new Error(
      `afterPack: ${missing.join(", ")} missing from ${llamaDir} — run npm run download:whisper-cpp, then npm run download:llama-server; llama-server would die at load on PCs without the VC++ redistributable`
    );
  }
}

function verifyUnpackedBinaries(context) {
  const unpackedDir = path.join(resolveResourcesDir(context), "app.asar.unpacked");
  const unpackedModulesDir = path.join(unpackedDir, "node_modules");

  const isWindows = context.electronPlatformName === "win32";

  const ffmpegPath = path.join(
    unpackedModulesDir,
    "ffmpeg-static",
    isWindows ? "ffmpeg.exe" : "ffmpeg"
  );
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

  // electron-builder strips *.exe from node_modules on non-Windows targets,
  // so the ps-list vendor executable only exists in Windows builds.
  if (isWindows) {
    const psListVendorDir = path.join(unpackedModulesDir, "ps-list", "vendor");
    const hasFastlist =
      fs.existsSync(psListVendorDir) &&
      fs.readdirSync(psListVendorDir).some((name) => /^fastlist-.*\.exe$/.test(name));
    if (!hasFastlist) {
      throw new Error(
        `afterPack: no fastlist-*.exe in ${psListVendorDir} — ps-list vendor executable was not unpacked from app.asar (asarUnpack/packaging failure); Windows process detection would break`
      );
    }
    const binDir = path.join(resolveResourcesDir(context), "bin");
    verifyWindowsOnnxRuntimePrivatized(binDir);
    verifyWindowsKeyListener(binDir);
    verifyWindowsFastPaste(binDir);
    verifyWindowsAppLauncher(binDir);
    verifyWindowsDesktopAgent(binDir);
    verifyWindowsLlamaRuntime(binDir);
  } else if (context.electronPlatformName === "linux" && process.env.CI) {
    const binDir = path.join(resolveResourcesDir(context), "bin");
    verifyLinuxDesktopAgent(binDir);
  }

  if (context.electronPlatformName === "darwin") {
    const binDir = path.join(resolveResourcesDir(context), "bin");
    const targetArch = Arch[context.arch];
    verifyMacDesktopHelper(
      binDir,
      "macos-app-launcher",
      targetArch,
      "npm run compile:app-launcher"
    );
    verifyMacDesktopHelper(
      binDir,
      "macos-desktop-agent",
      targetArch,
      "npm run compile:macos-desktop-agent"
    );
  }

  console.log("  afterPack: verified unpacked bundled binaries");
}

// ---------------------------------------------------------------------------
// Voice conversation dependencies (onnxruntime-node + onnxruntime-web)
// ---------------------------------------------------------------------------

// The voice worker runs its speech models on onnxruntime-node, which has no Intel Mac
// binding: an Intel Mac runs them on onnxruntime-web, and a universal app's arm64 half
// is the only one with a native runtime.
function requiredOrtBindings({ platform, arch }) {
  if (platform !== "darwin") return [arch];
  return arch === "x64" ? [] : ["arm64"];
}

// All Smart Turn loads from onnxruntime-web in Node (require → ort.node.min.js, which
// starts the threaded WASM build). electron-builder.json leaves out the package's other
// builds (~100 MB of browser, WebGPU and JSPI variants), so a mismatch there must fail
// here: a missing file otherwise only shows up as silence-only turn detection.
const SMART_TURN_RUNTIME_FILES = [
  "ort.node.min.js",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
];

function prepareVoiceDependencies(context) {
  const modulesDir = path.join(resolveResourcesDir(context), "app.asar.unpacked", "node_modules");
  const platform = context.electronPlatformName;
  const bindingDirs = requiredOrtBindings({ platform, arch: Arch[context.arch] }).map((arch) =>
    path.join(modulesDir, "onnxruntime-node", "bin", "napi-v6", platform, arch)
  );
  const missingBinding = bindingDirs.find(
    (dir) => !fs.existsSync(path.join(dir, "onnxruntime_binding.node"))
  );
  if (missingBinding) {
    throw new Error(
      `afterPack: missing onnxruntime_binding.node in ${missingBinding}; voice conversation would fail to load for this target`
    );
  }
  const ortDist = path.join(modulesDir, "onnxruntime-web", "dist");
  const missingRuntime = SMART_TURN_RUNTIME_FILES.filter(
    (file) => !fs.existsSync(path.join(ortDist, file))
  );
  if (missingRuntime.length > 0) {
    throw new Error(
      `afterPack: missing ${missingRuntime.join(", ")} in ${ortDist}; Smart Turn would fall back to silence-only turns`
    );
  }
  if (platform === "win32") {
    for (const dir of bindingDirs) {
      privatizeOnnxRuntimeDir(dir);
      verifyOnnxRuntimePrivatizedDir(dir);
      console.log(`  afterPack: onnxruntime-node loads ${WINDOWS_ONNXRUNTIME_PRIVATE_NAME}`);
    }
  }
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
  wrapLinuxBinary(context);
  verifyMeetingAecHelper(context);
  prepareVoiceDependencies(context);
  verifyUnpackedBinaries(context);
  verifyNoGgmlBesideWhisperServer(path.join(resolveResourcesDir(context), "bin"));
  if (shouldVerifyLinuxSqliteBaseline(context.electronPlatformName, Arch[context.arch])) {
    verifyLinuxSqliteBaseline(context.appOutDir, `${context.packager.executableName}-app`);
  }
  if (context.electronPlatformName === "darwin") {
    await require("./lib/pack-mac-sidecars").packMacSidecars(
      resolveResourcesDir(context),
      Arch[context.arch]
    );
    linkMacLibraries(context);
  }
  registerMacResourceBinariesForSigning(context);
  await signWindowsNativeModules(context);
};

exports.verifyWindowsOnnxRuntimePrivatized = verifyWindowsOnnxRuntimePrivatized;
exports.verifyWindowsKeyListener = verifyWindowsKeyListener;
exports.verifyWindowsFastPaste = verifyWindowsFastPaste;
exports.verifyWindowsAppLauncher = verifyWindowsAppLauncher;
exports.verifyWindowsDesktopAgent = verifyWindowsDesktopAgent;
exports.verifyMacDesktopHelper = verifyMacDesktopHelper;
exports.verifyLinuxDesktopAgent = verifyLinuxDesktopAgent;
exports.requiredOrtBindings = requiredOrtBindings;
exports.prepareVoiceDependencies = prepareVoiceDependencies;
exports.verifyNoGgmlBesideWhisperServer = verifyNoGgmlBesideWhisperServer;
exports.verifyWindowsLlamaRuntime = verifyWindowsLlamaRuntime;
exports.verifyRegistryPinned = verifyRegistryPinned;

exports.linkDuplicateLibraries = linkDuplicateLibraries;
