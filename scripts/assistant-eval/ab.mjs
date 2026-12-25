#!/usr/bin/env node
/**
 * Convenience A/B runner: checks out `--base <ref>` (default `main`) into a
 * temporary git worktree, overlays the current eval harness/datasets so both
 * sides run identical cases & scoring against their own `src/` code, then
 * prints the A/B regression diff.
 *
 * Exit codes:
 *   0 = no regressions
 *   1 = regressions detected (unless --no-fail-on-regression)
 *   2 = CLI / worktree / runner error
 *
 * Usage:
 *   npm run eval:assistant:ab -- --base main --target groq/openai/gpt-oss-120b --suite smoke
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

for (const name of [".env.local", ".env"]) {
  const file = path.join(REPO_ROOT, name);
  if (fs.existsSync(file)) dotenv.config({ path: file, override: false, quiet: true });
}
const DISALLOWED_FORWARD_FLAGS = new Set([
  "--out",
  "-o",
  "--dry-run",
  "--list-targets",
  "--list-cases",
]);

function parseArgs(argv) {
  let base = "main";
  let format = "md";
  let failOnRegression = true;
  const forward = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("Missing value for --base");
      base = val;
    } else if (arg === "--format") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) throw new Error("Missing value for --format");
      format = val;
    } else if (arg === "--no-fail-on-regression") {
      failOnRegression = false;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm run eval:assistant:ab -- [--base main] [--format terminal|md|json] [--no-fail-on-regression] <run.mjs flags...>"
      );
      process.exit(0);
    } else {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (DISALLOWED_FORWARD_FLAGS.has(flagName)) {
        throw new Error(
          `Flag ${flagName} is not supported in eval:assistant:ab; use eval:assistant directly.`
        );
      }
      forward.push(arg);
    }
  }
  return { base, format, failOnRegression, forward };
}

function main() {
  const { base, format, failOnRegression, forward } = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.join(REPO_ROOT, ".eval-runs", `ab-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  const baseOut = path.join(outDir, "baseline.jsonl");
  const candOut = path.join(outDir, "candidate.jsonl");

  let worktreeDir = null;
  let wtNodeModules = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned || !worktreeDir) return;
    cleaned = true;
    try {
      if (wtNodeModules && fs.existsSync(wtNodeModules)) fs.unlinkSync(wtNodeModules);
    } catch {}
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreeDir], {
        cwd: REPO_ROOT,
        stdio: "ignore",
      });
    } catch {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
      try {
        execFileSync("git", ["worktree", "prune"], { cwd: REPO_ROOT, stdio: "ignore" });
      } catch {}
    }
  };

  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // Preflight args & target credentials on the current tree before paying git worktree cost.
    const preflight = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts", "assistant-eval", "run.mjs"),
        ...forward,
        "--dry-run",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    if (preflight.status !== 0) {
      throw new Error(
        (preflight.stderr || preflight.stdout || "Preflight validation failed").trim()
      );
    }
    const dryReport = JSON.parse(preflight.stdout);
    const allowSkip = forward.includes("--allow-skipped-targets");
    const unready = (dryReport.targets ?? []).filter((t) => !t.credentialsReady);
    if (unready.length > 0 && (!allowSkip || unready.length === dryReport.targets.length)) {
      throw new Error(
        `Missing target credentials before A/B run: ${unready.map((t) => `${t.target} (${t.credentialNote})`).join("; ")}`
      );
    }

    const tmpRoot = fs.realpathSync(os.tmpdir());
    worktreeDir = fs.mkdtempSync(path.join(tmpRoot, "openwhispr-eval-base-"));
    console.log(`Creating temporary git worktree for ${base} at ${worktreeDir}...`);
    execFileSync("git", ["worktree", "add", "--detach", worktreeDir, base], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });

    wtNodeModules = path.join(worktreeDir, "node_modules");
    if (!fs.existsSync(wtNodeModules)) {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), wtNodeModules, linkType);
    }

    // Always overlay the current harness scripts & datasets so baseline and
    // candidate run identical scenarios and scoring against their own `src/`.
    const wtHarness = path.join(worktreeDir, "scripts", "assistant-eval");
    fs.rmSync(wtHarness, { recursive: true, force: true });
    fs.cpSync(path.join(REPO_ROOT, "scripts", "assistant-eval"), wtHarness, { recursive: true });

    console.log(`\n=== Running BASELINE (${base}) ===`);
    const baseRun = spawnSync(
      process.execPath,
      ["--import", "tsx", path.join(wtHarness, "run.mjs"), ...forward, "--out", baseOut],
      { cwd: worktreeDir, stdio: "inherit" }
    );
    if (baseRun.status !== 0 && baseRun.status !== 1) {
      throw new Error(`Baseline eval aborted with status ${baseRun.status}`);
    }
    if (!fs.existsSync(baseOut) || fs.statSync(baseOut).size === 0) {
      throw new Error(`Baseline eval produced no results at ${baseOut}`);
    }

    console.log("\n=== Running CANDIDATE (current working tree) ===");
    const candRun = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts", "assistant-eval", "run.mjs"),
        ...forward,
        "--out",
        candOut,
      ],
      { cwd: REPO_ROOT, stdio: "inherit" }
    );
    if (candRun.status !== 0 && candRun.status !== 1) {
      throw new Error(`Candidate eval aborted with status ${candRun.status}`);
    }
    if (!fs.existsSync(candOut) || fs.statSync(candOut).size === 0) {
      throw new Error(`Candidate eval produced no results at ${candOut}`);
    }

    console.log("\n=== A/B Regression Diff ===");
    const diffArgs = [
      "--import",
      "tsx",
      path.join(REPO_ROOT, "scripts", "assistant-eval", "diff.mjs"),
      baseOut,
      candOut,
      "--format",
      format,
      ...(failOnRegression ? ["--fail-on-regression"] : []),
    ];
    const diffRun = spawnSync(process.execPath, diffArgs, { cwd: REPO_ROOT, stdio: "inherit" });
    process.exitCode = diffRun.status ?? 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

try {
  main();
} catch (err) {
  console.error(err.message || err);
  process.exit(2);
}
