#!/usr/bin/env node

const crypto = require("crypto");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  buildManifest,
  computeManifestHash,
  ensureThirdPartySources,
  writeCmakeManifest,
} = require("./lib/meeting-aec-build");

const SUPPORTED_ARCHES = new Set(["arm64", "x64"]);

if (process.platform !== "darwin") {
  process.exit(0);
}

const archIndex = process.argv.indexOf("--arch");
const targetArch =
  (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

if (!SUPPORTED_ARCHES.has(targetArch)) {
  console.warn(`[meeting-aec-helper] Unsupported architecture: ${targetArch}`);
  process.exit(0);
}

const projectRoot = path.resolve(__dirname, "..");
const helperRoot = path.join(projectRoot, "native", "meeting-aec-helper");
const sourceDir = path.join(helperRoot, "src");
const outputDir = path.join(projectRoot, "resources", "bin");
const buildDir = path.join(helperRoot, "build", `darwin-${targetArch}`);
const generatedDir = path.join(buildDir, "generated");
const objectDir = path.join(buildDir, "obj");
const binaryName = `meeting-aec-helper-darwin-${targetArch}`;
const outputBinary = path.join(outputDir, binaryName);
const builtBinary = path.join(buildDir, "meeting-aec-helper");
const hashFile = path.join(outputDir, `.meeting-aec-helper.darwin-${targetArch}.hash`);

function log(message) {
  console.log(`[meeting-aec-helper] ${message}`);
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function hasCommand(command) {
  return spawnSync("which", [command], { stdio: "pipe" }).status === 0;
}

function resolveCmake() {
  if (process.env.CMAKE) return [process.env.CMAKE];
  if (hasCommand("cmake")) return ["cmake"];
  if (hasCommand("uvx")) return ["uvx", "--from", "cmake", "cmake"];
  return null;
}

function run(command, args, options = {}) {
  const { logCommand = true, ...spawnOptions } = options;
  if (logCommand) {
    log(`Running ${[command, ...args].join(" ")}`);
  }
  return spawnSync(command, args, {
    stdio: "inherit",
    cwd: projectRoot,
    env: process.env,
    ...spawnOptions,
  });
}

function getLocalFiles() {
  return [
    path.join(helperRoot, "CMakeLists.txt"),
    path.join(sourceDir, "main.cc"),
    path.join(sourceDir, "aec_processor.cc"),
    path.join(sourceDir, "aec_processor.h"),
    path.join(sourceDir, "null_aec_dump_factory.cc"),
    __filename,
    path.join(__dirname, "lib", "meeting-aec-build.js"),
  ];
}

function isUpToDate(currentHash) {
  if (!fs.existsSync(outputBinary) || !fs.existsSync(hashFile)) {
    return false;
  }

  return fs.readFileSync(hashFile, "utf8").trim() === currentHash;
}

function getDarwinArch() {
  return targetArch === "x64" ? "x86_64" : "arm64";
}

function getCompilerToolchain() {
  return {
    cc: hasCommand("clang") ? "clang" : null,
    cxx: hasCommand("clang++") ? "clang++" : null,
  };
}

function getSourceObjectName(sourcePath) {
  const hash = crypto.createHash("sha1").update(sourcePath).digest("hex").slice(0, 12);
  return `${hash}.o`;
}

function buildDirect(manifest) {
  const toolchain = getCompilerToolchain();
  if (!toolchain.cc || !toolchain.cxx) {
    return false;
  }

  fs.rmSync(objectDir, { recursive: true, force: true });
  ensureDir(objectDir);

  const includeArgs = manifest.includeDirs.flatMap((dir) => ["-I", dir]);
  const defineArgs = manifest.defines.map((define) => `-D${define}`);
  const commonArgs = [...manifest.compileOptions, ...includeArgs, ...defineArgs];
  const avx2Set = new Set(manifest.avx2Sources);
  const objectFiles = [];
  const localSources = [
    path.join(sourceDir, "main.cc"),
    path.join(sourceDir, "aec_processor.cc"),
    path.join(sourceDir, "null_aec_dump_factory.cc"),
  ];
  log(
    `Compiling ${manifest.cSources.length + manifest.cxxSources.length + localSources.length} sources`
  );

  for (const source of [...manifest.cSources, ...manifest.cxxSources, ...localSources]) {
    const outputObject = path.join(objectDir, getSourceObjectName(source));
    const compiler = source.endsWith(".c") ? toolchain.cc : toolchain.cxx;
    const languageArgs = source.endsWith(".c") ? ["-std=c11"] : ["-std=c++20"];
    const perSourceArgs = avx2Set.has(source) ? manifest.avx2CompileOptions : [];
    const result = run(
      compiler,
      [...languageArgs, ...commonArgs, ...perSourceArgs, "-c", source, "-o", outputObject],
      { logCommand: false }
    );

    if (result.status !== 0) {
      return false;
    }

    objectFiles.push(outputObject);
  }

  const linkArgs = [
    "-std=c++20",
    ...manifest.compileOptions,
    ...manifest.linkOptions,
    ...objectFiles,
    "-o",
    outputBinary,
  ];
  const linkResult = run(toolchain.cxx, linkArgs, { logCommand: false });
  return linkResult.status === 0 && fs.existsSync(outputBinary);
}

function configureCMake(cmake, cmakeManifestPath) {
  const [command, ...prefix] = cmake;
  return run(command, [
    ...prefix,
    "-S",
    helperRoot,
    "-B",
    buildDir,
    "-DMEETING_AEC_GENERATED_CMAKE=" + cmakeManifestPath,
    "-DCMAKE_BUILD_TYPE=Release",
    `-DCMAKE_OSX_ARCHITECTURES=${getDarwinArch()}`,
  ]);
}

function buildCMake(cmake) {
  const [command, ...prefix] = cmake;
  const result = run(command, [
    ...prefix,
    "--build",
    buildDir,
    "--config",
    "Release",
    "--parallel",
    String(os.availableParallelism()),
  ]);
  if (result.status !== 0 || !fs.existsSync(builtBinary)) {
    return false;
  }

  fs.copyFileSync(builtBinary, outputBinary);
  return true;
}

async function main() {
  ensureDir(outputDir);

  const currentHash = computeManifestHash(getLocalFiles(), targetArch);
  if (isUpToDate(currentHash)) {
    log("Binary is up to date, skipping build");
    return;
  }

  ensureDir(buildDir);
  ensureDir(generatedDir);

  const { webrtcApmRoot, abslRoot } = await ensureThirdPartySources(helperRoot);
  const manifest = buildManifest({
    helperRoot,
    webrtcApmRoot,
    abslRoot,
    targetArch,
  });

  let built = false;
  const cmakeManifestPath = path.join(generatedDir, "meeting-aec-sources.cmake");
  writeCmakeManifest(manifest, cmakeManifestPath);

  const cmake = resolveCmake();
  if (cmake) {
    const configured = configureCMake(cmake, cmakeManifestPath);
    if (configured.status === 0) {
      built = buildCMake(cmake);
    }
  }

  if (!built) {
    built = buildDirect(manifest);
  }

  if (!built) {
    console.warn("[meeting-aec-helper] Failed to build helper");
    process.exitCode = 1;
    return;
  }

  fs.chmodSync(outputBinary, 0o755);

  fs.writeFileSync(hashFile, currentHash);
  log(`Built ${binaryName}`);
}

main().catch((error) => {
  console.error(`[meeting-aec-helper] ${error.message}`);
  process.exitCode = 1;
});
