const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ARCH_TO_TARGET = {
  arm64: "arm64-apple-macosx11.0",
  x64: "x86_64-apple-macosx10.15",
};

// Mach-O CPU type constants for architecture verification
const ARCH_CPU_TYPE = {
  arm64: 0x0100000c, // CPU_TYPE_ARM64
  x64: 0x01000007, // CPU_TYPE_X86_64
};

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function verifyBinaryArch(binaryPath, expectedArch) {
  try {
    const fd = fs.openSync(binaryPath, "r");
    const header = Buffer.alloc(168);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    fs.closeSync(fd);
    if (bytesRead < 8) return false;

    const magicBE = header.readUInt32BE(0);
    if (magicBE === 0xcafebabe) {
      const sliceCount = Math.min(8, header.readUInt32BE(4));
      const slices = new Set();
      for (let i = 0; i < sliceCount && 8 + (i + 1) * 20 <= bytesRead; i += 1) {
        slices.add(header.readInt32BE(8 + i * 20));
      }
      if (expectedArch === "universal") {
        return slices.has(ARCH_CPU_TYPE.arm64) && slices.has(ARCH_CPU_TYPE.x64);
      }
      const expectedCpu = ARCH_CPU_TYPE[expectedArch];
      return Boolean(expectedCpu && slices.has(expectedCpu));
    }

    if (expectedArch === "universal") {
      return false;
    }

    const magic = header.readUInt32LE(0);
    if (magic !== 0xfeedfacf) {
      return false;
    }
    const cpuType = header.readInt32LE(4);
    const expectedCpu = ARCH_CPU_TYPE[expectedArch];
    return cpuType === expectedCpu;
  } catch {
    return false;
  }
}

function resolveTargetTable(minMacosVersion) {
  if (!minMacosVersion) return ARCH_TO_TARGET;
  return {
    arm64: `arm64-apple-macosx${minMacosVersion}`,
    x64: `x86_64-apple-macosx${minMacosVersion}`,
  };
}

// Shared build flow for the macOS Swift helper binaries (mic listener, globe
// listener, text monitor, calendar listener, app launcher, desktop agent).
// Compiles resources/<sourceName> to resources/bin/<binaryName> for the target
// arch (`arm64`, `x64`, or `universal` via `lipo -create`), skipping the build
// when the binary is up to date (mtime + source hash + arch check).
function buildMacosSwiftBinary({
  label,
  sourceName,
  binaryName,
  frameworks = [],
  linkerInfoPlist,
  minMacosVersion,
}) {
  if (process.platform !== "darwin") {
    process.exit(0);
  }

  const archIndex = process.argv.indexOf("--arch");
  const targetArch =
    (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

  const targetTable = resolveTargetTable(minMacosVersion);
  const isUniversal = targetArch === "universal";
  const swiftTarget = isUniversal ? null : targetTable[targetArch];
  if (!isUniversal && !swiftTarget) {
    console.error(`[${label}] Unsupported architecture: ${targetArch}`);
    process.exit(1);
  }

  const projectRoot = path.resolve(__dirname, "..", "..");
  const swiftSource = path.join(projectRoot, "resources", sourceName);
  const outputDir = path.join(projectRoot, "resources", "bin");
  const outputBinary = path.join(outputDir, binaryName);
  const hashFile = path.join(outputDir, `.${binaryName}.${targetArch}.hash`);
  const moduleCacheDir = path.join(outputDir, ".swift-module-cache");

  function log(message) {
    console.log(`[${label}] ${message}`);
  }

  if (!fs.existsSync(swiftSource)) {
    console.error(`[${label}] Swift source not found at ${swiftSource}`);
    process.exit(1);
  }

  ensureDir(outputDir);
  ensureDir(moduleCacheDir);

  let needsBuild = true;
  if (fs.existsSync(outputBinary)) {
    // Verify existing binary matches the target architecture
    if (!verifyBinaryArch(outputBinary, targetArch)) {
      log(`Existing binary is wrong architecture (expected ${targetArch}), rebuild needed`);
      needsBuild = true;
    } else {
      try {
        const binaryStat = fs.statSync(outputBinary);
        const sourceStat = fs.statSync(swiftSource);
        if (binaryStat.mtimeMs >= sourceStat.mtimeMs) {
          needsBuild = false;
        }
      } catch {
        needsBuild = true;
      }
    }
  }

  // Hash the Swift source plus any embedded plist, so edits to either rebuild
  function computeSourceHash() {
    let content = fs.readFileSync(swiftSource, "utf8");
    if (linkerInfoPlist) content += fs.readFileSync(linkerInfoPlist, "utf8");
    return crypto.createHash("sha256").update(content).digest("hex");
  }

  // Secondary check: compare source hash
  if (!needsBuild && fs.existsSync(outputBinary)) {
    try {
      const currentHash = computeSourceHash();

      if (fs.existsSync(hashFile)) {
        const savedHash = fs.readFileSync(hashFile, "utf8").trim();
        if (savedHash !== currentHash) {
          log("Source hash changed, rebuild needed");
          needsBuild = true;
        }
      } else {
        // No hash file for this architecture — force rebuild to ensure correct arch
        log(`No hash file for ${targetArch}, rebuild needed`);
        needsBuild = true;
      }
    } catch (err) {
      log(`Hash check failed: ${err.message}, forcing rebuild`);
      needsBuild = true;
    }
  }

  if (!needsBuild) {
    process.exit(0);
  }

  function attemptCompile(command, args) {
    log(`Compiling with ${[command, ...args].join(" ")}`);
    return spawnSync(command, args, {
      stdio: "inherit",
      env: {
        ...process.env,
        SWIFT_MODULE_CACHE_PATH: moduleCacheDir,
      },
    });
  }

  const infoPlistArgs = linkerInfoPlist
    ? [
        "-Xlinker",
        "-sectcreate",
        "-Xlinker",
        "__TEXT",
        "-Xlinker",
        "__info_plist",
        "-Xlinker",
        linkerInfoPlist,
      ]
    : [];
  const frameworkArgs = frameworks.flatMap((framework) => ["-framework", framework]);

  function compileSingleSlice(sliceTarget, sliceOutput) {
    const compileArgs = [
      swiftSource,
      "-O",
      "-target",
      sliceTarget,
      "-module-cache-path",
      moduleCacheDir,
      "-o",
      sliceOutput,
      ...infoPlistArgs,
      ...frameworkArgs,
    ];
    let res = attemptCompile("xcrun", ["swiftc", ...compileArgs]);
    if (res.status !== 0) {
      res = attemptCompile("swiftc", compileArgs);
    }
    return res;
  }

  if (isUniversal) {
    const armOut = `${outputBinary}.arm64.tmp`;
    const x64Out = `${outputBinary}.x64.tmp`;
    try {
      const armRes = compileSingleSlice(targetTable.arm64, armOut);
      if (armRes.status !== 0) {
        console.error(`[${label}] Failed to compile arm64 slice for ${binaryName}.`);
        process.exit(armRes.status ?? 1);
      }
      const x64Res = compileSingleSlice(targetTable.x64, x64Out);
      if (x64Res.status !== 0) {
        console.error(`[${label}] Failed to compile x64 slice for ${binaryName}.`);
        process.exit(x64Res.status ?? 1);
      }
      const lipoRes = spawnSync("lipo", ["-create", "-output", outputBinary, armOut, x64Out], {
        stdio: "inherit",
      });
      if (lipoRes.status !== 0) {
        console.error(`[${label}] Failed to assemble universal binary via lipo.`);
        process.exit(lipoRes.status ?? 1);
      }
    } finally {
      try {
        if (fs.existsSync(armOut)) fs.unlinkSync(armOut);
        if (fs.existsSync(x64Out)) fs.unlinkSync(x64Out);
      } catch {
        // ignore cleanup error
      }
    }
  } else {
    const result = compileSingleSlice(swiftTarget, outputBinary);
    if (result.status !== 0) {
      console.error(`[${label}] Failed to compile ${binaryName} binary.`);
      process.exit(result.status ?? 1);
    }
  }

  try {
    fs.chmodSync(outputBinary, 0o755);
  } catch (error) {
    console.warn(`[${label}] Unable to set executable permissions: ${error.message}`);
  }

  // Verify the compiled binary matches the target architecture
  if (!verifyBinaryArch(outputBinary, targetArch)) {
    console.error(
      `[${label}] FATAL: Compiled binary architecture does not match target (${targetArch}). ` +
        `This can happen when cross-compiling without setting TARGET_ARCH env var.`
    );
    process.exit(1);
  }

  // Save source hash after successful build
  try {
    fs.writeFileSync(hashFile, computeSourceHash());
  } catch (err) {
    // Non-critical, just log
    log(`Warning: Could not save source hash: ${err.message}`);
  }

  log(`Successfully built ${binaryName} (${targetArch}).`);
}

module.exports = { buildMacosSwiftBinary, verifyBinaryArch };
