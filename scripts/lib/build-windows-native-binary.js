const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function computeBuildHash(sourcePath, compilers) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(sourcePath));
  for (const c of compilers) {
    hash.update(`${c.name}:${c.command}:${c.args.join(" ")}`);
  }
  return hash.digest("hex");
}

function buildWindowsNativeBinary({
  label,
  sourcePath,
  outputDir,
  outputBinary,
  compilers,
  cleanupPaths = [],
  verifyBinary,
  downloadScript = null,
  fallbackMessage,
}) {
  if (process.platform !== "win32") {
    process.exit(0);
  }

  const projectRoot = path.resolve(__dirname, "..", "..");
  const hashFile = `${outputBinary}.sha256`;
  const log = (msg) => console.log(`[${label}] ${msg}`);

  const expectedHash = fs.existsSync(sourcePath) ? computeBuildHash(sourcePath, compilers) : null;

  if (fs.existsSync(outputBinary) && verifyBinary(outputBinary)) {
    if (!expectedHash) {
      log("Binary is up to date");
      return;
    }
    try {
      const savedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : "";
      if (savedHash === expectedHash) {
        log("Binary is up to date");
        return;
      }
    } catch {
      // Rebuild on unreadable hash
    }
  }

  ensureDir(outputDir);

  if (fs.existsSync(sourcePath)) {
    for (const compiler of compilers) {
      const checkResult = spawnSync(compiler.check.command, compiler.check.args, {
        stdio: "pipe",
        windowsHide: true,
      });
      if (checkResult.status !== 0 || checkResult.error) continue;

      let compileResult;
      try {
        compileResult = spawnSync(compiler.command, compiler.args, {
          stdio: "inherit",
          cwd: projectRoot,
          windowsHide: true,
        });
      } finally {
        for (const tempFile of cleanupPaths) {
          try {
            if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
          } catch {}
        }
      }

      if (compileResult.status === 0 && fs.existsSync(outputBinary)) {
        if (verifyBinary(outputBinary)) {
          if (expectedHash) {
            try {
              fs.writeFileSync(hashFile, `${expectedHash}\n`, "utf8");
            } catch {}
          }
          log(`Successfully compiled with ${compiler.name}`);
          return;
        }
        try {
          fs.rmSync(outputBinary, { force: true });
        } catch {}
      }
    }
  }

  if (downloadScript && fs.existsSync(downloadScript)) {
    const result = spawnSync(process.execPath, [downloadScript, "--force"], {
      stdio: "inherit",
      cwd: projectRoot,
    });
    if (result.status === 0 && fs.existsSync(outputBinary) && verifyBinary(outputBinary)) {
      if (expectedHash) {
        try {
          fs.writeFileSync(hashFile, `${expectedHash}\n`, "utf8");
        } catch {}
      }
      return;
    }
  }

  if (process.env.CI) {
    console.error(`[${label}] Failed to compile or download ${path.basename(outputBinary)} in CI.`);
    process.exit(1);
  }

  console.warn(`[${label}] ${fallbackMessage}`);
}

module.exports = { buildWindowsNativeBinary };
