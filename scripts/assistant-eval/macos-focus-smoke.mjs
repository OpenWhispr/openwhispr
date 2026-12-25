#!/usr/bin/env node
/**
 * Opt-in local macOS Live-Window Focus & Paste Smoke Runner.
 *
 * Verifies real macOS Accessibility + native OpenWhispr helpers
 * (`macos-fast-paste` and `macos-text-monitor`) against scratch TextEdit
 * windows (never runs in CI).
 *
 * Usage:
 *   npm run eval:focus-smoke:mac              # prerequisite check (dry-run)
 *   npm run eval:focus-smoke:mac -- --run     # runs live desktop smoke test
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const FAST_PASTE_BIN = path.join(REPO_ROOT, "resources", "bin", "macos-fast-paste");
const TEXT_MONITOR_BIN = path.join(REPO_ROOT, "resources", "bin", "macos-text-monitor");
const OSASCRIPT_TIMEOUT_MS = 5000;

function osascript(script) {
  return execFileSync("osascript", ["-e", script], {
    encoding: "utf8",
    timeout: OSASCRIPT_TIMEOUT_MS,
  }).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Mirrors writeTextOutput() in resources/macos-text-monitor.swift:23-33.
export function parseAppContextOutput(stdout) {
  const result = {};
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (line.startsWith("APP_NAME:")) result.appName = line.slice("APP_NAME:".length);
    else if (line.startsWith("APP_NAME_B64:")) {
      result.appName = Buffer.from(line.slice("APP_NAME_B64:".length), "base64").toString("utf8");
    } else if (line.startsWith("BUNDLE_ID:")) {
      result.bundleId = line.slice("BUNDLE_ID:".length);
    } else if (line.startsWith("WINDOW_TITLE:")) {
      result.windowTitle = line.slice("WINDOW_TITLE:".length);
    } else if (line.startsWith("WINDOW_TITLE_B64:")) {
      result.windowTitle = Buffer.from(line.slice("WINDOW_TITLE_B64:".length), "base64").toString(
        "utf8"
      );
    }
  }
  return result;
}

function isDirectEntry(metaUrl) {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(metaUrl);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const runLive = args.includes("--run");

  if (process.platform !== "darwin") {
    console.error("macos-focus-smoke only runs on macOS (darwin).");
    process.exit(2);
  }
  if (process.env.CI) {
    console.error(
      "macos-focus-smoke requires an interactive macOS desktop session and must not run in CI."
    );
    process.exit(2);
  }

  const hasFastPaste = fs.existsSync(FAST_PASTE_BIN);
  const hasTextMonitor = fs.existsSync(TEXT_MONITOR_BIN);
  if (!runLive) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          platform: process.platform,
          fastPasteBinary: FAST_PASTE_BIN,
          fastPasteExists: hasFastPaste,
          textMonitorBinary: TEXT_MONITOR_BIN,
          textMonitorExists: hasTextMonitor,
          hint:
            hasFastPaste && hasTextMonitor
              ? "Pass --run to execute the live TextEdit focus & paste smoke check."
              : "Run `npm run compile:fast-paste && npm run compile:text-monitor` first, then pass --run.",
        },
        null,
        2
      )
    );
    return;
  }

  if (!hasFastPaste) {
    throw new Error(`Missing ${FAST_PASTE_BIN}. Run \`npm run compile:fast-paste\` first.`);
  }
  if (!hasTextMonitor) {
    throw new Error(`Missing ${TEXT_MONITOR_BIN}. Run \`npm run compile:text-monitor\` first.`);
  }

  const originalClipboard = spawnSync("pbpaste", [], { encoding: "utf8" }).stdout ?? "";
  const sentinel = `OPENWHISPR_FOCUS_SMOKE_${Date.now()}`;
  const results = [];
  const createdWindowIds = [];

  try {
    // 1. Open a fresh scratch TextEdit document and record its exact window id
    // (TextEdit's AppleScript `window` class exposes `id`, while `document` does not).
    const winId1 = osascript(`
      tell application "TextEdit"
        activate
        make new document
        set text of front document to ""
        return id of front window
      end tell
    `);
    if (winId1) createdWindowIds.push(winId1);
    await sleep(400);

    const textEditPid = osascript(
      'tell application "System Events" to get unix id of first process whose name is "TextEdit"'
    );

    // 2. Probe editability & window context via the REAL macos-text-monitor binary.
    const editableProbe = spawnSync(TEXT_MONITOR_BIN, ["--editable-target", textEditPid], {
      encoding: "utf8",
      timeout: 5000,
    });
    const ctxBefore = spawnSync(TEXT_MONITOR_BIN, ["--app-context", textEditPid], {
      encoding: "utf8",
      timeout: 5000,
    });
    const ctxBeforeParsed = parseAppContextOutput(ctxBefore.stdout);
    const editableVerdict = (editableProbe.stdout || "").trim();
    results.push({
      check: "native_editable_target_probe",
      passed: editableProbe.status === 0 && /^EDITABLE$/m.test(editableVerdict),
      detail: `exit=${editableProbe.status}, verdict=${JSON.stringify(editableVerdict)}`,
    });

    // 3. Deliver sentinel via the REAL macos-fast-paste protocol (`--await-read <ms> --session <id>`).
    const sessionId = crypto.randomUUID();
    const paste = spawnSync(FAST_PASTE_BIN, ["--await-read", "3000", "--session", sessionId], {
      input: sentinel,
      encoding: "utf8",
      timeout: 6000,
    });
    await sleep(250);

    const pastePosted = /^PASTE_POSTED(?: typed)?$/m.test(paste.stdout || "");
    const pasteRead = /^PASTE_(?:READ \d+|TYPED)$/m.test(paste.stdout || "");
    const docText = osascript(
      `tell application "TextEdit" to get text of document of window id ${winId1}`
    );
    const pasteLanded = docText.includes(sentinel);
    results.push({
      check: "live_external_caret_paste",
      passed: paste.status === 0 && pastePosted && pasteRead && pasteLanded,
      detail:
        paste.status === 2
          ? "Accessibility / PostEvent permission denied (exit 2)"
          : paste.status === 3
            ? "Keyboard layout lookup failed (exit 3)"
            : `exit=${paste.status}, posted=${pastePosted}, read=${pasteRead}, landed=${pasteLanded}`,
    });

    // 4. Open a second scratch TextEdit window (same PID) and verify macos-text-monitor
    // observes the WINDOW_TITLE drift that SelectionManager uses to abort stale pastes.
    const winId2 = osascript(`
      tell application "TextEdit"
        activate
        make new document
        return id of front window
      end tell
    `);
    if (winId2) createdWindowIds.push(winId2);
    await sleep(300);

    const ctxAfter = spawnSync(TEXT_MONITOR_BIN, ["--app-context", textEditPid], {
      encoding: "utf8",
      timeout: 5000,
    });
    const ctxAfterParsed = parseAppContextOutput(ctxAfter.stdout);
    const titleBefore = ctxBeforeParsed.windowTitle ?? null;
    const titleAfter = ctxAfterParsed.windowTitle ?? null;
    results.push({
      check: "native_same_pid_window_title_drift",
      passed:
        ctxBefore.status === 0 &&
        ctxAfter.status === 0 &&
        Boolean(titleBefore && titleAfter && titleBefore !== titleAfter),
      detail: `${JSON.stringify(titleBefore)} -> ${JSON.stringify(titleAfter)}`,
    });
  } finally {
    // Close ONLY the scratch windows we created by exact window id, never touching user docs.
    for (const id of createdWindowIds.reverse()) {
      try {
        osascript(`tell application "TextEdit" to close window id ${id} saving no`);
      } catch {}
    }
    spawnSync("pbcopy", [], { input: originalClipboard, encoding: "utf8" });
  }

  console.log(JSON.stringify({ platform: process.platform, results }, null, 2));
  if (results.some((r) => !r.passed)) process.exitCode = 1;
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(2);
  });
}
