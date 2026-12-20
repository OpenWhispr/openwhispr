#!/usr/bin/env node
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { downloadFile, parseArgs, setExecutable } = require("./lib/download-utils");

const WHISPER_CPP_VERSION = "v1.9.1";
const SOURCE_URL = `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${WHISPER_CPP_VERSION}.tar.gz`;
const SOURCE_SHA256 = "147267177eef7b22ec3d2476dd514d1b12e160e176230b740e3d1bd600118447";

const TARGETS = {
  "darwin-arm64": {
    outputName: "whisper-server-darwin-arm64",
    cmakeArgs: [
      "-DCMAKE_OSX_ARCHITECTURES=arm64",
      "-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0",
      "-DGGML_METAL=ON",
      "-DGGML_BLAS=OFF",
    ],
  },
  "darwin-x64": {
    outputName: "whisper-server-darwin-x64",
    cmakeArgs: [
      "-DCMAKE_OSX_ARCHITECTURES=x86_64",
      "-DCMAKE_OSX_DEPLOYMENT_TARGET=13.3",
      "-DGGML_METAL=OFF",
      "-DGGML_NATIVE=OFF",
    ],
  },
};

const PROJECT_ROOT = path.join(__dirname, "..");
const BIN_DIR = path.join(PROJECT_ROOT, "resources", "bin");
const WORK_DIR = path.join(PROJECT_ROOT, "native", "whisper-cpp");

function markerPath(platformArch, binDir = BIN_DIR) {
  return path.join(binDir, `.whisper-cpp-${platformArch}.json`);
}

function isCompleteInstall(platformArch, binDir = BIN_DIR) {
  const target = TARGETS[platformArch];
  if (!target || !fs.existsSync(path.join(binDir, target.outputName))) return false;
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath(platformArch, binDir), "utf8"));
    return marker.version === WHISPER_CPP_VERSION && marker.source === SOURCE_SHA256;
  } catch {
    return false;
  }
}

function cmakeConfigureArgs(platformArch, sourceDir, buildDir) {
  return [
    "-S",
    sourceDir,
    "-B",
    buildDir,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
    "-DWHISPER_BUILD_TESTS=OFF",
    "-DWHISPER_BUILD_SERVER=ON",
    "-DWHISPER_BUILD_EXAMPLES=ON",
    "-DWHISPER_SDL2=OFF",
    "-DWHISPER_CURL=OFF",
    ...TARGETS[platformArch].cmakeArgs,
  ];
}

function hasCommand(command) {
  return spawnSync("which", [command], { stdio: "ignore" }).status === 0;
}

function resolveCmake() {
  if (process.env.CMAKE) return [process.env.CMAKE];
  if (hasCommand("cmake")) return ["cmake"];
  if (hasCommand("uvx")) return ["uvx", "--from", "cmake", "cmake"];
  return null;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function fetchSource() {
  const archivePath = path.join(WORK_DIR, `whisper.cpp-${WHISPER_CPP_VERSION}.tar.gz`);
  const sourceDir = path.join(WORK_DIR, `whisper.cpp-${WHISPER_CPP_VERSION.replace(/^v/, "")}`);
  if (fs.existsSync(path.join(sourceDir, "CMakeLists.txt"))) return sourceDir;

  fs.mkdirSync(WORK_DIR, { recursive: true });
  if (!fs.existsSync(archivePath) || sha256File(archivePath) !== SOURCE_SHA256) {
    console.log(`[whisper-server] Downloading ${SOURCE_URL}`);
    await downloadFile(SOURCE_URL, archivePath);
  }
  const digest = sha256File(archivePath);
  if (digest !== SOURCE_SHA256) {
    fs.rmSync(archivePath, { force: true });
    throw new Error(
      `whisper.cpp source checksum mismatch: expected ${SOURCE_SHA256}, got ${digest}`
    );
  }

  fs.rmSync(sourceDir, { recursive: true, force: true });
  const result = spawnSync("tar", ["-xzf", path.basename(archivePath)], {
    cwd: WORK_DIR,
    stdio: "inherit",
  });
  if (result.status !== 0 || !fs.existsSync(path.join(sourceDir, "CMakeLists.txt"))) {
    throw new Error("Could not extract the whisper.cpp source");
  }
  return sourceDir;
}

function run(command, args) {
  const result = spawnSync(command[0], [...command.slice(1), ...args], { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${[...command, ...args].join(" ")} exited with ${result.status}`);
  }
}

async function buildTarget(platformArch, { force = false } = {}) {
  const target = TARGETS[platformArch];
  if (!target) throw new Error(`Unsupported platform/arch: ${platformArch}`);

  if (!force && isCompleteInstall(platformArch)) {
    console.log(`[whisper-server] ${target.outputName} ${WHISPER_CPP_VERSION} is up to date`);
    return;
  }

  const cmake = resolveCmake();
  if (!cmake) {
    throw new Error(
      "cmake is required to build whisper-server: brew install cmake (or install uv)"
    );
  }

  const sourceDir = await fetchSource();
  const buildDir = path.join(WORK_DIR, `build-${platformArch}`);
  fs.rmSync(buildDir, { recursive: true, force: true });

  console.log(
    `[whisper-server] Building ${target.outputName} from whisper.cpp ${WHISPER_CPP_VERSION}`
  );
  run(cmake, cmakeConfigureArgs(platformArch, sourceDir, buildDir));
  run(cmake, [
    "--build",
    buildDir,
    "--config",
    "Release",
    "--target",
    "whisper-server",
    "-j",
    String(os.availableParallelism()),
  ]);

  const builtBinary = path.join(buildDir, "bin", "whisper-server");
  if (!fs.existsSync(builtBinary)) throw new Error(`Build produced no ${builtBinary}`);

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const outputPath = path.join(BIN_DIR, target.outputName);
  fs.rmSync(outputPath, { force: true });
  fs.copyFileSync(builtBinary, outputPath);
  setExecutable(outputPath);
  fs.writeFileSync(
    markerPath(platformArch),
    JSON.stringify({ version: WHISPER_CPP_VERSION, source: SOURCE_SHA256, libraries: [] })
  );
  console.log(`[whisper-server] Built ${target.outputName}`);
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[whisper-server] Skipping: whisper-server is built on macOS only");
    return;
  }
  const args = parseArgs();
  const targets = args.isAll ? Object.keys(TARGETS) : [args.platformArch];
  for (const platformArch of targets) {
    await buildTarget(platformArch, { force: args.isForce });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[whisper-server] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  SOURCE_SHA256,
  TARGETS,
  WHISPER_CPP_VERSION,
  cmakeConfigureArgs,
  isCompleteInstall,
};
