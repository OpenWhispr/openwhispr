const { clipboard } = require("electron");
const debugLogger = require("./debugLogger");

// Newest rows can be failed takes with no text, so look past a few of them.
const HISTORY_LOOKBACK = 50;

// A global shortcut fires on the press. Lifting only its modifiers for the paste
// would leave its letter held, and that letter would repeat into the text field.
const KEY_RELEASE_TIMEOUT_MS = 3000;

// Remote sessions fetch the clipboard over the network, and only once the paste
// arrives there. With the local timings they can still see the old clipboard,
// or see it again because it was already put back.
const REMOTE_PASTE_TIMINGS = { settleMs: 250, restoreDelayMs: 3000 };
const REMOTE_DESKTOP_EXES = new Set([
  "mstsc.exe",
  "msrdc.exe",
  "vmconnect.exe",
  "teamviewer.exe",
  "anydesk.exe",
  "rustdesk.exe",
  "parsecd.exe",
  "wfica32.exe",
  "vmware-view.exe",
  "vmware-remotemks.exe",
  "remotedesktopmanager.exe",
  "screenconnect.windowsclient.exe",
]);

function isRemoteDesktopWindow(target) {
  return REMOTE_DESKTOP_EXES.has(String(target?.exeName || "").toLowerCase());
}

/**
 * Pastes the newest history entry into the window in front, exactly as saved,
 * and puts the clipboard back afterwards.
 * @returns {Promise<"pasted" | "empty" | "failed" | "failed-copied">} "failed-copied"
 *   leaves the text on the clipboard for a manual paste.
 */
async function pasteLastTranscript({ databaseManager, clipboardManager, selectionManager }) {
  let text = null;
  const failure = () => (text && clipboard.readText() === text ? "failed-copied" : "failed");
  try {
    text = databaseManager
      .getTranscriptions(HISTORY_LOOKBACK)
      .find((row) => row.text?.trim())?.text;
    if (!text) return "empty";

    const target = await selectionManager?.probeForegroundWindow?.({
      keyReleaseTimeoutMs: KEY_RELEASE_TIMEOUT_MS,
    });
    const remote = isRemoteDesktopWindow(target);
    const result = await clipboardManager.pasteText(text, {
      restoreClipboard: true,
      silentAccessibilityCheck: true,
      ...(remote ? REMOTE_PASTE_TIMINGS : {}),
    });
    debugLogger.debug(
      "Paste last transcript finished",
      { pasted: result?.pasted !== false, reason: result?.reason, remote },
      "clipboard"
    );
    if (result?.pasted === false) return failure();
    // macOS reports only later that nothing in front took the text.
    if (await result?.notRead) {
      await result.restoreComplete;
      return failure();
    }
    return "pasted";
  } catch (error) {
    debugLogger.warn("Paste last transcript failed", { error: error.message }, "clipboard");
    return failure();
  }
}

module.exports = { pasteLastTranscript, isRemoteDesktopWindow, REMOTE_PASTE_TIMINGS };
