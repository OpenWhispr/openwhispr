#!/usr/bin/env node

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

if (process.platform !== "darwin") process.exit(0);

const ARCH_TO_TARGET = {
  arm64: "arm64-apple-macosx11.0",
  x64: "x86_64-apple-macosx10.15",
};

const ARCH_CPU_TYPE = {
  arm64: 0x0100000c, // CPU_TYPE_ARM64
  x64: 0x01000007, // CPU_TYPE_X86_64
};

function verifyBinaryArch(binaryPath, expectedArch) {
  let fd;
  try {
    fd = fs.openSync(binaryPath, "r");
    const header = Buffer.alloc(8);
    if (fs.readSync(fd, header, 0, 8, 0) < 8) return false;
    if (header.readUInt32LE(0) !== 0xfeedfacf) return false;
    return header.readInt32LE(4) === ARCH_CPU_TYPE[expectedArch];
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

const archIndex = process.argv.indexOf("--arch");
const targetArch =
  (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

const target = ARCH_TO_TARGET[targetArch];
if (!target) {
  console.error(`[frontmost] Unsupported macOS architecture: ${targetArch}`);
  process.exit(1);
}

const resources = path.resolve(__dirname, "..", "resources");
const source = path.join(resources, "macos-frontmost.m");
const outputDir = path.join(resources, "bin");
const output = path.join(outputDir, "macos-frontmost.node");
const hashFile = path.join(outputDir, `.macos-frontmost.${targetArch}.hash`);

if (!fs.existsSync(source)) {
  console.error(`[frontmost] Source not found at ${source}`);
  process.exit(1);
}

const sourceHash = crypto.createHash("sha256").update(fs.readFileSync(source, "utf8")).digest("hex");

let needsBuild = true;
if (fs.existsSync(output) && verifyBinaryArch(output, targetArch)) {
  try {
    const binaryStat = fs.statSync(output);
    const sourceStat = fs.statSync(source);
    if (
      binaryStat.mtimeMs >= sourceStat.mtimeMs &&
      fs.existsSync(hashFile) &&
      fs.readFileSync(hashFile, "utf8").trim() === sourceHash
    ) {
      needsBuild = false;
    }
  } catch {
    needsBuild = true;
  }
}

if (!needsBuild) process.exit(0);

const prefix = process.env.npm_config_nodedir || path.resolve(path.dirname(process.execPath), "..");
const include = [path.join(prefix, "include", "node"), path.join(prefix, "src")].find((dir) =>
  fs.existsSync(path.join(dir, "node_api.h"))
);
if (!include) {
  console.error(
    "[frontmost] Missing node_api.h. Set npm_config_nodedir to a Node.js prefix with headers."
  );
  process.exit(1);
}

const temp = `${output}.${process.pid}.tmp`;
fs.mkdirSync(outputDir, { recursive: true });
try {
  execFileSync(
    "xcrun",
    [
      "clang",
      "-target",
      target,
      "-Os",
      "-fobjc-arc",
      "-fvisibility=hidden",
      "-DNAPI_VERSION=8",
      "-I",
      include,
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-framework",
      "AppKit",
      source,
      "-o",
      temp,
    ],
    { stdio: "inherit" }
  );
  if (!verifyBinaryArch(temp, targetArch)) {
    console.error(`[frontmost] Compiled addon architecture does not match target (${targetArch}).`);
    process.exit(1);
  }
  fs.renameSync(temp, output);
  fs.writeFileSync(hashFile, sourceHash);
  console.log(`[frontmost] Built ${output} (${targetArch})`);
} finally {
  fs.rmSync(temp, { force: true });
}
