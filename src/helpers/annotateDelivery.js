const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { Notification, shell } = require("electron");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const { getSafeTempDir, getUserTempDir } = require("./safeTempDir");
const { parseWindowHandle } = require("./windowsPasteTarget");
const { formatTerminalPrompt } = require("./annotateTargets");

const ANNOTATE_TEMP_SUBDIR = "openwhispr-annotate";
const TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FOCUS_SETTLE_MS = 140;
const SPLIT_PASTE_SETTLE_MS = 180;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The user's own temp dir first. On Windows it sits under the profile, whose name may
// hold a space, so the safe temp dir is the second choice for a path a CLI must read.
function annotateTempDirs() {
  return [...new Set([getUserTempDir(), getSafeTempDir()])].map((dir) =>
    path.join(dir, ANNOTATE_TEMP_SUBDIR)
  );
}

function getAnnotateTempDir({ spaceFree = false } = {}) {
  const dir = annotateTempDirs().find((candidate) => !spaceFree || !/\s/.test(candidate));
  if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir ?? null;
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
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  try {
    for (const dir of annotateTempDirs()) {
      if (!fs.existsSync(dir)) continue;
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
    }
  } catch {}
  return removed;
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

const ACTIVATION_SETTLE_MS = 350;

async function activateTargetWindow(
  target,
  { textEditMonitor, selectionManager, platform = process.platform } = {}
) {
  if (!target) return false;
  if (platform === "darwin") {
    const hasPid = Number.isInteger(target.pid) && target.pid > 0;
    // An already-frontmost Chromium app loses its field's focus when activated
    // again (#668), so it is left alone.
    if (hasPid && (await textEditMonitor?._readFrontmostPid?.()) === target.pid) return true;
    // Activating a process leaves a minimized window in the Dock; reopening the app
    // restores it. The window then needs a moment before its input takes a paste.
    const reopened = target.bundleId ? await runExec("open", ["-b", target.bundleId]) : false;
    const activated = hasPid ? Boolean(await textEditMonitor?.activatePid?.(target.pid)) : reopened;
    if (activated) await new Promise((resolve) => setTimeout(resolve, ACTIVATION_SETTLE_MS));
    return activated;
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

// Read-only: whether the target still has the keyboard. Unknown reads as no, since
// Enter submits whatever has focus.
async function isTargetFrontmost(
  target,
  { textEditMonitor, selectionManager, platform = process.platform } = {}
) {
  if (platform === "darwin") {
    return (
      Number.isInteger(target.pid) && (await textEditMonitor?._readFrontmostPid?.()) === target.pid
    );
  }
  const front = await selectionManager?._probeTarget?.();
  if (platform === "win32") {
    const wanted = parseWindowHandle(target.windowId);
    return wanted !== null && front?.kind === "win-hwnd" && parseWindowHandle(front.id) === wanted;
  }
  // wmctrl lists window ids in hex, xdotool in decimal.
  return front?.kind === "x11-window" && Number(front.id) === Number(target.windowId);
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
    label: i18nMain.t("annotate.targets.copyOnly"),
    deliveryMode: "clipboard-only",
  };

  // Terminal CLIs (Gemini @path, Claude Code path attachment) split on spaces;
  // macOS userData ("Application Support") contains a space, so a terminal gets
  // a space-free temp copy whenever existingFilePath has whitespace.
  const needsSpaceFreePath =
    resolvedTarget.deliveryMode === "path-and-text" &&
    typeof existingFilePath === "string" &&
    /\s/.test(existingFilePath);
  const tempDir =
    existingFilePath && !needsSpaceFreePath
      ? null
      : getAnnotateTempDir({ spaceFree: needsSpaceFreePath });
  const filePath = tempDir ? saveAnnotationPng(pngBuffer, { dir: tempDir }) : existingFilePath;
  setImmediate(() => sweepStaleAnnotationTempFiles());

  const notifyParams = {
    target: resolvedTarget.label,
    pasteKey: platform === "darwin" ? "⌘V" : "Ctrl+V",
    fileName: path.basename(filePath),
  };
  const t = (key) => i18nMain.t(`annotate.notifications.${key}`, notifyParams);

  // Whatever stops the automatic paste, the screenshot stays on the clipboard for the
  // user to paste where they meant it.
  const copyInstead = (error, bodyKey) => {
    clipboardManager.copyImageToClipboard(pngBuffer);
    notify(t("copiedForTitle"), t(bodyKey));
    return {
      success: true,
      delivered: false,
      fallbackCopied: true,
      mode: "clipboard-fallback",
      targetLabel: resolvedTarget.label,
      filePath,
      error,
    };
  };

  if (resolvedTarget.deliveryMode === "clipboard-only") {
    clipboardManager.copyImageToClipboard(pngBuffer);
    notify(t("copiedTitle"), t(cleanTranscript ? "copiedSavedBody" : "copiedBody"));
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
    notify(t("openedTitle"), t("openedBody"));
    return {
      success: true,
      delivered: true,
      mode: "opened-url",
      targetLabel: resolvedTarget.label,
      filePath,
      transcript: cleanTranscript,
    };
  }

  if (needsSpaceFreePath && !tempDir) {
    return copyInstead("no_space_free_path", "pasteUnavailableBody");
  }

  const focus = { textEditMonitor, selectionManager, platform };
  // A paste goes to whatever has focus, so without the target in front there is none.
  if (!(await activateTargetWindow(resolvedTarget, focus))) {
    return copyInstead("activation_failed", "activationFailedBody");
  }
  await delay(FOCUS_SETTLE_MS);

  const targetWindow = resolvedTarget.windowId || undefined;
  const confirmTarget = () => isTargetFrontmost(resolvedTarget, focus);

  try {
    if (resolvedTarget.deliveryMode === "path-and-text") {
      const { cliAgentId } = resolvedTarget;
      const { primaryText, followUpText } = formatTerminalPrompt(
        filePath,
        cleanTranscript,
        cliAgentId
      );
      const pasteOptions = { allowClipboardFallback: true, targetWindow };

      // Each paste restores the clipboard it found, and the second starts once the
      // first has restored, so the pair ends on the user's own clipboard.
      let lastPaste = await clipboardManager.pasteText(primaryText, pasteOptions);
      if (followUpText && lastPaste?.pasted !== false) {
        await lastPaste?.restoreComplete;
        await delay(SPLIT_PASTE_SETTLE_MS);
        lastPaste = await clipboardManager.pasteText(followUpText, pasteOptions);
      }

      // Enter in a terminal with no agent CLI would run the pasted line as a command.
      if (autoSubmit && cliAgentId && lastPaste?.pasted !== false) {
        await lastPaste?.restoreComplete;
        await delay(80);
        await clipboardManager.pressEnter({ confirmTarget });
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
      confirmTarget,
      targetWindow,
      allowClipboardFallback: true,
    });

    if (result?.pasted === false) {
      notify(t("copiedForTitle"), t("pasteUnavailableBody"));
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
    return copyInstead(error.message, "pasteFailedBody");
  }
}

module.exports = {
  ANNOTATE_TEMP_SUBDIR,
  annotateTempDirs,
  getAnnotateTempDir,
  buildCaptureFilename,
  saveAnnotationPng,
  sweepStaleAnnotationTempFiles,
  activateTargetWindow,
  isTargetFrontmost,
  deliverAnnotation,
};
