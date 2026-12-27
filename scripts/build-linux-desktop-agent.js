#!/usr/bin/env node

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { linuxBaselineFlags } = require("./lib/linux-baseline-flags");

if (process.platform !== "linux") {
  console.log("[linux-desktop-agent] Skipping: not on Linux");
  process.exit(0);
}

const projectRoot = path.resolve(__dirname, "..");
const cSource = path.join(projectRoot, "resources", "linux-desktop-agent.c");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "linux-desktop-agent");
const hashFile = path.join(outputDir, ".linux-desktop-agent.hash");

function log(message) {
  console.log(`[linux-desktop-agent] ${message}`);
}

if (!fs.existsSync(cSource)) {
  console.error(`[linux-desktop-agent] C source not found at ${cSource}`);
  process.exit(1);
}

if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

function getPkgFlags(pkg, extraLibs = []) {
  try {
    const exists = spawnSync("pkg-config", ["--exists", pkg], { stdio: "pipe" });
    if (exists.status !== 0) return [];
    const cflags = spawnSync("pkg-config", ["--cflags", pkg], { stdio: "pipe" });
    const libs = spawnSync("pkg-config", ["--libs", pkg], { stdio: "pipe" });
    if (cflags.status === 0 && libs.status === 0) {
      return [
        ...cflags.stdout.toString().trim().split(/\s+/),
        ...libs.stdout.toString().trim().split(/\s+/),
        ...extraLibs,
      ].filter(Boolean);
    }
  } catch {
    // ignore missing pkg-config
  }
  return [];
}

function hasHeader(headerName) {
  for (const compiler of ["gcc", "cc"]) {
    try {
      const res = spawnSync(compiler, ["-E", "-x", "c", "-"], {
        input: `#include <stdio.h>\n#include <${headerName}>\n`,
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      if (res.status === 0) return true;
    } catch {
      // try next compiler
    }
  }
  return false;
}

const baselineFlags = linuxBaselineFlags();
const xiPkgFlags = getPkgFlags("xi");
const xiFlags =
  xiPkgFlags.length > 0 ? xiPkgFlags : hasHeader("X11/extensions/XInput2.h") ? ["-lXi"] : [];
const atspiFlags = getPkgFlags("atspi-2", ["-lgobject-2.0", "-lglib-2.0"]);
// Prefer gdk-pixbuf-2.0 (`libgdk_pixbuf-2.0.so.0` shares an identical SONAME across
// Debian/Ubuntu/Fedora/RHEL/Arch/openSUSE, avoiding libjpeg.so.8 vs libjpeg.so.62 mismatch).
const pixbufFlags = getPkgFlags("gdk-pixbuf-2.0");
const jpegPkgFlags = pixbufFlags.length === 0 ? getPkgFlags("libjpeg") : [];
const jpegFlags =
  pixbufFlags.length === 0
    ? jpegPkgFlags.length > 0
      ? jpegPkgFlags
      : hasHeader("jpeglib.h")
        ? ["-ljpeg"]
        : []
    : [];

const allowMinimal = process.argv.includes("--allow-minimal");
const hasAtspi = atspiFlags.length > 0;
const hasJpeg = pixbufFlags.length > 0 || jpegFlags.length > 0;

if (!allowMinimal && (!hasAtspi || !hasJpeg)) {
  const missing = [
    !hasAtspi ? "libatspi2.0-dev (atspi-2)" : null,
    !hasJpeg ? "libgdk-pixbuf-2.0-dev or libjpeg-dev" : null,
  ]
    .filter(Boolean)
    .join(" and ");
  const msg = `[linux-desktop-agent] Missing required Linux desktop-agent headers/libs: ${missing}. Pass --allow-minimal only for local X11-only testing.`;
  if (process.env.CI) {
    console.error(msg);
    process.exit(1);
  }
  console.warn(msg);
  process.exit(0);
}

const compileArgs = [
  "-O2",
  "-std=c11",
  ...baselineFlags,
  ...(allowMinimal ? ["-DALLOW_MINIMAL_LINUX_AGENT"] : []),
  "-Wall",
  "-Wextra",
  cSource,
  "-o",
  outputBinary,
  "-lX11",
  "-lXext",
  "-lXtst",
  "-ldl",
  "-lm",
];

if (xiFlags.length > 0) {
  compileArgs.push("-DHAVE_XINPUT2", ...xiFlags);
}
if (atspiFlags.length > 0) {
  compileArgs.push("-DHAVE_ATSPI", ...atspiFlags);
}
if (pixbufFlags.length > 0) {
  compileArgs.push("-DHAVE_GDK_PIXBUF", ...pixbufFlags);
} else if (jpegFlags.length > 0) {
  compileArgs.push("-DHAVE_LIBJPEG", ...jpegFlags);
}

function computeBuildHash() {
  const sourceContent = fs.readFileSync(cSource, "utf8");
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ arch: process.arch, compileArgs, sourceContent }))
    .digest("hex");
}

let needsBuild = true;
if (fs.existsSync(outputBinary)) {
  try {
    const currentHash = computeBuildHash();
    if (fs.existsSync(hashFile) && fs.readFileSync(hashFile, "utf8").trim() === currentHash) {
      needsBuild = false;
    }
  } catch {
    needsBuild = true;
  }
}

if (!needsBuild) {
  process.exit(0);
}

// Remove any stale cached binary before compiling so a failed build cannot ship an older binary.
try {
  if (fs.existsSync(outputBinary)) fs.unlinkSync(outputBinary);
  if (fs.existsSync(hashFile)) fs.unlinkSync(hashFile);
} catch {
  // ignore
}

function attemptCompile(compiler, args) {
  log(`Compiling with ${[compiler, ...args].join(" ")}`);
  return spawnSync(compiler, args, { stdio: "inherit", env: process.env });
}

let result = attemptCompile("gcc", compileArgs);
if (result.status !== 0) {
  result = attemptCompile("cc", compileArgs);
}

if (result.status !== 0) {
  const msg =
    "[linux-desktop-agent] Failed to compile linux-desktop-agent. Install libx11-dev, libxext-dev, libxtst-dev, libxi-dev, libatspi2.0-dev, and libgdk-pixbuf-2.0-dev.";
  if (process.env.CI) {
    console.error(msg);
    process.exit(1);
  }
  console.warn(msg);
  process.exit(0);
}

try {
  fs.chmodSync(outputBinary, 0o755);
  fs.writeFileSync(hashFile, computeBuildHash());
} catch (err) {
  log(`Warning: ${err.message}`);
}

log("Successfully built linux-desktop-agent.");
