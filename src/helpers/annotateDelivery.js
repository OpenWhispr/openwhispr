const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { Notification, shell } = require("electron");
const debugLogger = require("./debugLogger");
const { getUserTempDir } = require("./safeTempDir");
const { formatTerminalPrompt } = require("./annotateTargets");

const ANNOTATE_TEMP_SUBDIR = "openwhispr-annotate";
const TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FOCUS_SETTLE_MS = 140;
const SPLIT_PASTE_SETTLE_MS = 180;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getAnnotateTempDir() {
  const dir = path.join(getUserTempDir(), ANNOTATE_TEMP_SUBDIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function buildCaptureFilename(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `annotate-${stamp}-${suffix}.png`;
}

function saveAnnotationPng(pngBuffer, { dir = getAnnotateTempDir(), now = new Date() } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, buildCaptureFilename(now));
  fs.writeFileSync(filePath, pngBuffer, { mode: 0o600 });
  return filePath;
}

function sweepStaleAnnotationTempFiles({ maxAgeMs = TEMP_SWEEP_MAX_AGE_MS } = {}) {
  try {
    const dir = path.join(getUserTempDir(), ANNOTATE_TEMP_SUBDIR);
    if (!fs.existsSync(dir)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".png")) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

function runExec(command, args, timeoutMs = 1200) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs }, (error) => resolve(!error));
  });
}

function notifyUser(title, body) {
  try {
    if (
      Notification &&
      typeof Notification.isSupported === "function" &&
      Notification.isSupported()
    ) {
      new Notification({ title, body, silent: true }).show();
    }
  } catch {}
}

async function activateTargetWindow(
  target,
  { textEditMonitor, selectionManager, platform = process.platform } = {}
) {
  if (!target) return false;
  if (platform === "darwin") {
    if (Number.isInteger(target.pid) && target.pid > 0) {
      // Reuse TextEditMonitor.activatePid so already-frontmost Chromium apps
      // never lose first-responder focus (#668) and activation is confirmed.
      const ok = await textEditMonitor?.activatePid?.(target.pid);
      if (ok) return true;
    }
    if (target.bundleId) {
      return await runExec("open", ["-b", target.bundleId]);
    }
    return false;
  }

  if (platform === "win32") {
    if (target.windowId && selectionManager?.restoreWinTarget) {
      return await selectionManager.restoreWinTarget({ kind: "win-hwnd", id: target.windowId });
    }
    return false;
  }

  if (platform === "linux" && target.windowId) {
    if (await runExec("xdotool", ["windowactivate", "--sync", String(target.windowId)])) {
      return true;
    }
    return await runExec("wmctrl", ["-i", "-a", String(target.windowId)]);
  }

  return false;
}

async function deliverAnnotation({
  pngBuffer,
  existingFilePath = null,
  transcript = "",
  target,
  autoSubmit = false,
  clipboardManager,
  textEditMonitor,
  selectionManager,
  openExternal = (url) => shell.openExternal(url),
  notify = notifyUser,
  platform = process.platform,
} = {}) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
    return { success: false, error: "empty_image" };
  }

  const cleanTranscript = typeof transcript === "string" ? transcript.trim() : "";
  const resolvedTarget = target || {
    id: "clipboard",
    label: "Copy Only",
    deliveryMode: "clipboard-only",
  };

  // Terminal CLIs (Gemini @path, Claude Code path attachment) split on spaces;
  // macOS userData ("Application Support") contains a space, so use a
  // space-free temp copy whenever existingFilePath has whitespace.
  const needsSpaceFreePath =
    resolvedTarget.deliveryMode === "path-and-text" &&
    typeof existingFilePath === "string" &&
    /\s/.test(existingFilePath);
  const filePath =
    existingFilePath && !needsSpaceFreePath ? existingFilePath : saveAnnotationPng(pngBuffer);
  setImmediate(() => sweepStaleAnnotationTempFiles());

  const pasteKeyLabel = platform === "darwin" ? "⌘V" : "Ctrl+V";

  if (resolvedTarget.deliveryMode === "clipboard-only") {
    clipboardManager.copyImageToClipboard(pngBuffer);
    notify(
      "Screenshot copied",
      cleanTranscript
        ? `Press ${pasteKeyLabel} to paste your screenshot (saved at ${path.basename(filePath)}).`
        : `Press ${pasteKeyLabel} to paste your annotated screenshot.`
    );
    return {
      success: true,
      delivered: true,
      mode: "clipboard-only",
      targetLabel: resolvedTarget.label,
      filePath,
      transcript: cleanTranscript,
    };
  }

  if (resolvedTarget.deliveryMode === "open-url-clipboard" && resolvedTarget.launchUrl) {
    clipboardManager.copyImageToClipboard(pngBuffer);
    await openExternal(resolvedTarget.launchUrl);
    notify(
      `Opened ${resolvedTarget.label}`,
      `Annotated screenshot copied — press ${pasteKeyLabel} to paste.`
    );
    return {
      success: true,
      delivered: true,
      mode: "opened-url",
      targetLabel: resolvedTarget.label,
      filePath,
      transcript: cleanTranscript,
    };
  }

  const activated = await activateTargetWindow(resolvedTarget, {
    textEditMonitor,
    selectionManager,
    platform,
  });
  if (activated) {
    await delay(FOCUS_SETTLE_MS);
  }

  try {
    if (resolvedTarget.deliveryMode === "path-and-text") {
      const promptAgentId = resolvedTarget.cliAgentId || resolvedTarget.id;
      const { primaryText, followUpText } = formatTerminalPrompt(
        filePath,
        cleanTranscript,
        promptAgentId
      );

      const firstPaste = await clipboardManager.pasteText(primaryText, {
        allowClipboardFallback: true,
        targetWindow: resolvedTarget.windowId || undefined,
        restoreClipboard: !followUpText,
      });

      let lastPaste = firstPaste;
      if (followUpText) {
        await firstPaste?.restoreComplete;
        await delay(SPLIT_PASTE_SETTLE_MS);
        lastPaste = await clipboardManager.pasteText(followUpText, {
          allowClipboardFallback: true,
          targetWindow: resolvedTarget.windowId || undefined,
          restoreClipboard: true,
        });
      }

      if (autoSubmit && lastPaste?.pasted !== false) {
        await lastPaste?.restoreComplete;
        await delay(80);
        await clipboardManager.pressEnter();
      }

      return {
        success: true,
        delivered: lastPaste?.pasted !== false,
        fallbackCopied: lastPaste?.pasted === false,
        mode: "path-and-text",
        targetLabel: resolvedTarget.label,
        filePath,
      };
    }

    const result = await clipboardManager.pasteImageAndText({
      pngBuffer,
      transcript: cleanTranscript,
      autoSubmit,
      targetWindow: resolvedTarget.windowId || undefined,
      allowClipboardFallback: true,
    });

    if (result?.pasted === false) {
      notify(
        `Copied for ${resolvedTarget.label}`,
        `Automatic paste unavailable — press ${pasteKeyLabel} to paste manually.`
      );
    }

    return {
      success: true,
      delivered: result?.pasted !== false,
      fallbackCopied: result?.pasted === false,
      reason: result?.reason,
      mode: "image-then-text",
      targetLabel: resolvedTarget.label,
      filePath,
    };
  } catch (error) {
    debugLogger.warn(
      "Annotation delivery failed; falling back to clipboard",
      { error: error.message, targetId: resolvedTarget.id },
      "annotate"
    );
    clipboardManager.copyImageToClipboard(pngBuffer);
    notify(
      `Copied for ${resolvedTarget.label}`,
      `Automatic paste failed — press ${pasteKeyLabel} to paste your screenshot.`
    );
    return {
      success: true,
      delivered: false,
      fallbackCopied: true,
      mode: "clipboard-fallback",
      targetLabel: resolvedTarget.label,
      filePath,
      error: error.message,
    };
  }
}

module.exports = {
  ANNOTATE_TEMP_SUBDIR,
  getAnnotateTempDir,
  buildCaptureFilename,
  saveAnnotationPng,
  sweepStaleAnnotationTempFiles,
  activateTargetWindow,
  deliverAnnotation,
};
