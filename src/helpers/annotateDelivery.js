const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawnSync } = require("child_process");
const { Notification, shell } = require("electron");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const { getSafeTempDir, getUserTempDir } = require("./safeTempDir");
const { parseWindowHandle } = require("./windowsPasteTarget");
const { formatTerminalPrompt, sanitizeTerminalText } = require("./annotateTargets");

const ANNOTATE_TEMP_SUBDIR = "openwhispr-annotate";
const TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FOCUS_SETTLE_MS = 140;
const SPLIT_PASTE_SETTLE_MS = 180;
const ACTIVATION_SETTLE_MS = 350;
const CHAT_FOCUS_SETTLE_MS = 220;
const NEW_CHAT_SETTLE_MS = 280;

// Unambiguous chat-focus shortcuts used only as a one-shot retry when an IDE
// reports PASTE_NOT_READ (meaning no input box had focus on the first attempt).
function resolveFocusChatShortcut(target) {
  if (!target || target.variant !== "ide") return null;
  if (target.id === "antigravity" || target.id === "cursor") {
    return { key: "l", shift: false };
  }
  return null;
}

// Verified new-chat shortcuts for desktop/IDE apps where the keystroke cannot
// open a blank browser window or untitled code file.
function resolveNewChatShortcut(target, platform = process.platform) {
  if (!target) return null;
  if (target.id === "chatgpt" && target.variant === "desktop") {
    return platform === "win32" ? { key: "o", shift: true } : { key: "n", shift: false };
  }
  if (
    (target.id === "claude" && target.variant === "desktop") ||
    (target.id === "antigravity" && target.variant === "ide")
  ) {
    return { key: "n", shift: false };
  }
  return null;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const hardenedWindowsDirs = new Set();

function windowsProgramDataSuffix() {
  if (!process.env.USERNAME) return "";
  const identity = `${process.env.USERDOMAIN || ""}\\${process.env.USERNAME}`;
  const hash = crypto
    .createHash("sha256")
    .update(identity.toLowerCase())
    .digest("hex")
    .slice(0, 12);
  return `-${hash}`;
}

// The user's own temp dir first. On Windows it sits under the profile, whose name may
// hold a space, so the safe temp dir is the second choice for a path a CLI must read.
function annotateTempDirs() {
  const userDir = getUserTempDir();
  const safeDir = getSafeTempDir();
  const dirs = [path.join(userDir, ANNOTATE_TEMP_SUBDIR)];
  if (safeDir !== userDir) {
    const suffix = process.platform === "win32" ? windowsProgramDataSuffix() : "";
    dirs.push(path.join(safeDir, `openwhispr-annotate${suffix}`));
  }
  return [...new Set(dirs)];
}

function getAnnotateTempDir({ spaceFree = false } = {}) {
  const dir = annotateTempDirs().find((candidate) => !spaceFree || !/\s/.test(candidate));
  if (dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // On Windows, falling back from %TEMP% to ProgramData inherits Users:(RX);
    // synchronously lock the per-user dir ACL to the current user + SYSTEM before writing PNGs.
    if (
      process.platform === "win32" &&
      dir !== path.join(getUserTempDir(), ANNOTATE_TEMP_SUBDIR) &&
      !hardenedWindowsDirs.has(dir)
    ) {
      const user = process.env.USERNAME;
      if (user) {
        const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
        const res = spawnSync(
          "icacls",
          [dir, "/inheritance:r", "/grant:r", `${principal}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"],
          { timeout: 2000, windowsHide: true }
        );
        if (res.status === 0) hardenedWindowsDirs.add(dir);
      }
    }
  }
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

async function activateTargetWindow(
  target,
  { textEditMonitor, selectionManager, platform = process.platform } = {}
) {
  if (!target) return false;
  if (platform === "darwin") {
    const hasPid = Number.isInteger(target.pid) && target.pid > 0;
    const needsWindowRaise =
      hasPid &&
      Boolean(target.matchedTitle) &&
      (target.windowCount || 0) > 1 &&
      typeof textEditMonitor?.raiseWindowByTitle === "function";

    // An already-frontmost Chromium app loses its field's focus when activated
    // again (#668), so it is left alone unless a specific background window must
    // be raised first. For `previous`, the already-frontmost window IS the one
    // the user invoked Annotate from.
    if (hasPid && (await textEditMonitor?._readFrontmostPid?.()) === target.pid) {
      if (needsWindowRaise && target.id !== "previous") {
        const raised = await textEditMonitor.raiseWindowByTitle(target.pid, target.matchedTitle);
        if (raised === false) return false;
        if (raised === true) await delay(ACTIVATION_SETTLE_MS);
      }
      return true;
    }
    // Activating a process leaves a minimized window in the Dock; reopening the app
    // restores it. The window then needs a moment before its input takes a paste.
    const reopened = target.bundleId ? await runExec("open", ["-b", target.bundleId]) : false;
    const activated = hasPid ? Boolean(await textEditMonitor?.activatePid?.(target.pid)) : reopened;
    if (!activated) return false;
    if (needsWindowRaise) {
      const raised = await textEditMonitor.raiseWindowByTitle(target.pid, target.matchedTitle);
      if (raised === false && target.id !== "previous") return false;
    }
    await delay(ACTIVATION_SETTLE_MS);
    return true;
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
  if (front?.kind === "atspi-pid") {
    const frontPid = Number(front.id);
    return Number.isInteger(target.pid) && target.pid > 0 && frontPid === target.pid;
  }
  if (front?.kind === "hyprland-window") {
    if (Number.isInteger(target.pid) && target.pid > 0 && front.pid === target.pid) return true;
    return Boolean(target.windowId) && String(front.id) === String(target.windowId);
  }
  if (front?.kind === "kde-window") {
    return Boolean(target.windowId) && String(front.id) === String(target.windowId);
  }
  // wmctrl lists window ids in hex, xdotool in decimal.
  const wantedX11 = target.windowId != null && target.windowId !== "" ? Number(target.windowId) : 0;
  const frontX11 = front?.id != null && front.id !== "" ? Number(front.id) : 0;
  return (
    front?.kind === "x11-window" &&
    Number.isFinite(wantedX11) &&
    wantedX11 > 0 &&
    frontX11 === wantedX11
  );
}

async function deliverAnnotation({
  pngBuffer,
  existingFilePath = null,
  transcript = "",
  target,
  autoSubmit = false,
  newChat = false,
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
  // both macOS userData ("Application Support") and Windows profiles with spaces
  // ("C:\Users\First Last\...") require a space-free temp path for terminal delivery.
  const isTerminalDelivery = resolvedTarget.deliveryMode === "path-and-text";
  const existingHasSpaces = typeof existingFilePath === "string" && /\s/.test(existingFilePath);
  const canReuseExisting = Boolean(existingFilePath) && (!isTerminalDelivery || !existingHasSpaces);
  let filePath = canReuseExisting ? existingFilePath : null;
  if (!canReuseExisting) {
    try {
      const tempDir = getAnnotateTempDir({ spaceFree: isTerminalDelivery });
      filePath = tempDir ? saveAnnotationPng(pngBuffer, { dir: tempDir }) : null;
    } catch (error) {
      debugLogger.warn(
        "Failed to persist annotation temp PNG; falling back without file path",
        { error: error.message },
        "annotate"
      );
      filePath = null;
    }
  }
  setImmediate(() => sweepStaleAnnotationTempFiles());

  const notifyParams = {
    target: resolvedTarget.label,
    pasteKey: platform === "darwin" ? "⌘V" : "Ctrl+V",
    fileName: filePath ? path.basename(filePath) : "",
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

  if (isTerminalDelivery && !filePath) {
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
  const canVerifyFrontmost =
    platform === "darwin"
      ? typeof textEditMonitor?._readFrontmostPid === "function"
      : typeof selectionManager?._probeTarget === "function";
  const validateTarget = canVerifyFrontmost ? confirmTarget : undefined;

  if (newChat && typeof clipboardManager.pressShortcut === "function") {
    const newChatShortcut = resolveNewChatShortcut(resolvedTarget, platform);
    if (newChatShortcut) {
      const started = await clipboardManager.pressShortcut(newChatShortcut.key, {
        shift: newChatShortcut.shift,
        confirmTarget,
      });
      if (started) await delay(NEW_CHAT_SETTLE_MS);
    }
  }

  let imageAlreadyPasted = false;
  let terminalFallbackText = null;
  try {
    if (resolvedTarget.deliveryMode === "path-and-text") {
      const { cliAgentId } = resolvedTarget;
      const { primaryText, followUpText } = formatTerminalPrompt(
        filePath,
        cleanTranscript,
        cliAgentId
      );
      terminalFallbackText = `${primaryText}${followUpText || ""}`;
      const pasteOptions = {
        allowClipboardFallback: true,
        targetWindow,
        ...(validateTarget ? { validateTarget } : {}),
      };

      // Each paste restores the clipboard it found, and the second starts once the
      // first has restored, so the pair ends on the user's own clipboard.
      let lastPaste = await clipboardManager.pasteText(primaryText, pasteOptions);
      let verdict = lastPaste?.readVerdict ? await lastPaste.readVerdict : null;
      let pasteNotRead = verdict === "PASTE_NOT_READ";
      let unpastedText = null;
      if (lastPaste?.pasted === false || pasteNotRead) {
        unpastedText = `${primaryText}${followUpText || ""}`;
      } else if (followUpText) {
        await lastPaste?.restoreComplete;
        await delay(SPLIT_PASTE_SETTLE_MS);
        terminalFallbackText = followUpText;
        lastPaste = await clipboardManager.pasteText(followUpText, pasteOptions);
        verdict = lastPaste?.readVerdict ? await lastPaste.readVerdict : null;
        pasteNotRead = verdict === "PASTE_NOT_READ";
        if (lastPaste?.pasted === false || pasteNotRead) {
          unpastedText = followUpText;
        }
      }

      const delivered = lastPaste?.pasted !== false && !pasteNotRead;
      if (!delivered) {
        // Target-changed / PASTE_NOT_READ restores the original clipboard; wait for that
        // restore before placing the unpasted text on the clipboard for manual paste.
        await lastPaste?.restoreComplete;
        if (unpastedText) {
          await writeFallbackText(clipboardManager, unpastedText);
        }
        notify(t("copiedForTitle"), t(pasteNotRead ? "pasteNotReadBody" : "pasteUnavailableBody"));
      }

      // Enter in a terminal with no confirmed agent CLI would run the pasted line as a command.
      const allowAutoSubmit =
        autoSubmit && Boolean(cliAgentId) && resolvedTarget.autoSubmitSafe !== false && delivered;
      let autoSubmitted = false;
      if (allowAutoSubmit) {
        await lastPaste?.restoreComplete;
        await delay(80);
        autoSubmitted = Boolean(await clipboardManager.pressEnter({ confirmTarget }));
      }

      return {
        success: true,
        delivered,
        autoSubmitted,
        fallbackCopied: !delivered,
        ...(pasteNotRead ? { reason: "paste-not-read" } : {}),
        mode: "path-and-text",
        targetLabel: resolvedTarget.label,
        filePath,
      };
    }

    const focusChatShortcut = resolveFocusChatShortcut(resolvedTarget);
    const result = await clipboardManager.pasteImageAndText({
      pngBuffer,
      transcript: cleanTranscript,
      autoSubmit,
      confirmTarget,
      validateTarget,
      targetWindow,
      allowClipboardFallback: true,
      onImagePasted: () => {
        imageAlreadyPasted = true;
      },
      ...(focusChatShortcut && typeof clipboardManager.pressShortcut === "function"
        ? {
            onPasteNotRead: async () => {
              imageAlreadyPasted = false;
              const focused = await clipboardManager.pressShortcut(focusChatShortcut.key, {
                shift: focusChatShortcut.shift,
                confirmTarget,
              });
              if (!focused) return false;
              await delay(CHAT_FOCUS_SETTLE_MS);
              return true;
            },
          }
        : {}),
    });

    if (result?.pasted === false) {
      notify(
        t("copiedForTitle"),
        t(result.reason === "paste-not-read" ? "pasteNotReadBody" : "pasteUnavailableBody")
      );
    }

    return {
      success: true,
      delivered: result?.pasted !== false,
      autoSubmitted: Boolean(result?.autoSubmitted),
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
    // Preserve text prompt on clipboard when image already pasted or for terminal
    // path-and-text delivery where users expect the path + prompt text.
    const textFallback = (imageAlreadyPasted && cleanTranscript) || terminalFallbackText || null;
    if (textFallback) {
      try {
        if (typeof clipboardManager.writeClipboard === "function") {
          await clipboardManager.writeClipboard(textFallback);
        } else {
          const { clipboard } = require("electron");
          clipboard?.writeText?.(textFallback);
        }
      } catch {}
      notify(t("copiedForTitle"), t("pasteFailedBody"));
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
    return copyInstead(error.message, "pasteFailedBody");
  }
}

async function writeFallbackText(clipboardManager, text) {
  try {
    if (typeof clipboardManager?.writeClipboard === "function") {
      await clipboardManager.writeClipboard(text);
    } else {
      const { clipboard } = require("electron");
      clipboard?.writeText?.(text);
    }
  } catch {}
}

/**
 * Text-only handoff for Voice Assistant requests like "Send a message to Gemini
 * to explore..." where no screen capture was attached or requested.
 */
async function deliverTextToApp({
  transcript = "",
  target,
  autoSubmit = false,
  newChat = false,
  clipboardManager,
  textEditMonitor,
  selectionManager,
  openExternal = (url) => shell.openExternal(url),
  notify = notifyUser,
  platform = process.platform,
} = {}) {
  const resolvedTarget = target || {
    id: "clipboard",
    label: i18nMain.t("annotate.targets.copyOnly"),
    deliveryMode: "clipboard-only",
  };
  const isTerminal =
    resolvedTarget.deliveryMode === "path-and-text" || resolvedTarget.isTerminal === true;
  const cleanTranscript = isTerminal
    ? sanitizeTerminalText(transcript)
    : typeof transcript === "string"
      ? transcript.trim()
      : "";
  if (!cleanTranscript) {
    return { success: false, error: "empty_prompt" };
  }

  const notifyParams = {
    target: resolvedTarget.label,
    pasteKey: platform === "darwin" ? "⌘V" : "Ctrl+V",
    fileName: "",
  };
  const t = (key) => i18nMain.t(`annotate.notifications.${key}`, notifyParams);

  const copyTextInstead = async (error, bodyKey) => {
    await writeFallbackText(clipboardManager, cleanTranscript);
    notify(t("copiedForTitle"), t(bodyKey));
    return {
      success: true,
      delivered: false,
      autoSubmitted: false,
      fallbackCopied: true,
      mode: "text-only",
      targetLabel: resolvedTarget.label,
      error,
    };
  };

  if (resolvedTarget.deliveryMode === "clipboard-only") {
    await writeFallbackText(clipboardManager, cleanTranscript);
    notify(t("textCopiedTitle"), t("textCopiedBody"));
    return {
      success: true,
      delivered: true,
      autoSubmitted: false,
      mode: "clipboard-only",
      targetLabel: resolvedTarget.label,
      transcript: cleanTranscript,
    };
  }

  if (resolvedTarget.deliveryMode === "open-url-clipboard" && resolvedTarget.launchUrl) {
    await writeFallbackText(clipboardManager, cleanTranscript);
    await openExternal(resolvedTarget.launchUrl);
    notify(t("openedTitle"), t("textOpenedBody"));
    return {
      success: true,
      delivered: true,
      autoSubmitted: false,
      mode: "opened-url",
      targetLabel: resolvedTarget.label,
      transcript: cleanTranscript,
    };
  }

  const focus = { textEditMonitor, selectionManager, platform };
  if (!(await activateTargetWindow(resolvedTarget, focus))) {
    return await copyTextInstead("activation_failed", "textActivationFailedBody");
  }
  await delay(FOCUS_SETTLE_MS);

  const targetWindow = resolvedTarget.windowId || undefined;
  const confirmTarget = () => isTargetFrontmost(resolvedTarget, focus);
  const canVerifyFrontmost =
    platform === "darwin"
      ? typeof textEditMonitor?._readFrontmostPid === "function"
      : typeof selectionManager?._probeTarget === "function";
  const validateTarget = canVerifyFrontmost ? confirmTarget : undefined;

  if (newChat && typeof clipboardManager.pressShortcut === "function") {
    const newChatShortcut = resolveNewChatShortcut(resolvedTarget, platform);
    if (newChatShortcut) {
      const started = await clipboardManager.pressShortcut(newChatShortcut.key, {
        shift: newChatShortcut.shift,
        confirmTarget,
      });
      if (started) await delay(NEW_CHAT_SETTLE_MS);
    }
  }

  const pasteOptions = {
    allowClipboardFallback: true,
    targetWindow,
    ...(validateTarget ? { validateTarget } : {}),
  };

  try {
    let pasteResult = await clipboardManager.pasteText(cleanTranscript, pasteOptions);
    await pasteResult?.restoreComplete;
    let verdict = pasteResult?.readVerdict ? await pasteResult.readVerdict : null;

    if (
      pasteResult?.pasted !== false &&
      verdict === "PASTE_NOT_READ" &&
      typeof clipboardManager.pressShortcut === "function"
    ) {
      const focusChatShortcut = resolveFocusChatShortcut(resolvedTarget);
      if (focusChatShortcut) {
        const focused = await clipboardManager.pressShortcut(focusChatShortcut.key, {
          shift: focusChatShortcut.shift,
          confirmTarget,
        });
        if (focused) {
          await delay(CHAT_FOCUS_SETTLE_MS);
          pasteResult = await clipboardManager.pasteText(cleanTranscript, pasteOptions);
          await pasteResult?.restoreComplete;
          verdict = pasteResult?.readVerdict ? await pasteResult.readVerdict : null;
        }
      }
    }

    const pasteNotRead = verdict === "PASTE_NOT_READ";
    const pasted = pasteResult?.pasted !== false && !pasteNotRead;
    if (!pasted) {
      await writeFallbackText(clipboardManager, cleanTranscript);
      notify(t("copiedForTitle"), t(pasteNotRead ? "pasteNotReadBody" : "pasteUnavailableBody"));
      return {
        success: true,
        delivered: false,
        autoSubmitted: false,
        fallbackCopied: true,
        reason: pasteNotRead ? "paste-not-read" : pasteResult?.reason,
        mode: "text-only",
        targetLabel: resolvedTarget.label,
      };
    }

    const allowAutoSubmit =
      autoSubmit &&
      (!isTerminal ||
        (Boolean(resolvedTarget.cliAgentId) && resolvedTarget.autoSubmitSafe !== false));
    let autoSubmitted = false;
    if (allowAutoSubmit) {
      await delay(80);
      autoSubmitted = Boolean(await clipboardManager.pressEnter({ confirmTarget }));
    }

    return {
      success: true,
      delivered: true,
      autoSubmitted,
      fallbackCopied: false,
      mode: "text-only",
      targetLabel: resolvedTarget.label,
    };
  } catch (error) {
    debugLogger.warn(
      "Text-only app handoff failed; falling back to clipboard",
      { error: error.message, targetId: resolvedTarget.id },
      "annotate"
    );
    return await copyTextInstead(error.message, "textPasteFailedBody");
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
  resolveFocusChatShortcut,
  resolveNewChatShortcut,
  deliverAnnotation,
  deliverTextToApp,
};
