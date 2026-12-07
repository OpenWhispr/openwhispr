// Pure delivery planner for Annotate (#3634). annotateDelivery.js executes the
// plan in a fixed order: save, paste image, paste text, copy image and text.
// The mode list mirrors src/utils/annotateSettings.ts (pinned by
// test/utils/annotateSettings.test.js).

const ANNOTATE_DELIVERY_MODES = ["auto", "save-file", "clipboard"];
const DEFAULT_ANNOTATE_DELIVERY_MODE = "auto";

function normalizeAnnotateDeliveryMode(value) {
  return typeof value === "string" && ANNOTATE_DELIVERY_MODES.includes(value)
    ? value
    : DEFAULT_ANNOTATE_DELIVERY_MODE;
}

function normalizeTranscript(transcript) {
  return typeof transcript === "string" ? transcript.trim() : "";
}

// One shell argument that nothing expands: single quotes on macOS and Linux
// (where `$`, backticks and `\` still expand inside double quotes), double
// quotes on Windows, where `"` cannot appear in a path.
function quotePathForPaste(filePath, platform) {
  if (platform === "win32") return `"${filePath}"`;
  return `'${String(filePath).replace(/'/g, "'\\''")}'`;
}

/**
 * The text pasted after a file save: the quoted path, so a terminal or agent
 * reads one inert argument even with spaces, then a space and the transcript.
 * No newline, so a terminal submits nothing until the user presses Enter. An
 * empty transcript leaves just the quoted path.
 */
function buildPathText(filePath, transcript, platform = process.platform) {
  const quoted = quotePathForPaste(filePath, platform);
  const text = normalizeTranscript(transcript);
  return text ? `${quoted} ${text}` : quoted;
}

/**
 * Decides what delivery does. Returns:
 *   mode            the normalized mode
 *   saveFile        write the PNG to the annotations folder first
 *   pasteImage      put the PNG on the clipboard and paste it
 *   pasteText       "none" | "transcript" | "path" (buildPathText of the saved file)
 *   copyImageAndText leave image and transcript on the clipboard, no paste
 *   transcript      the trimmed transcript ("" when nothing was said)
 *   fellBackToFile  "auto" could not paste an image (terminal or Linux)
 *   outcome         "pasted" | "saved" | "copied" when every step succeeds
 */
function planAnnotateDelivery({ mode, isTerminal, transcript, platform } = {}) {
  const normalizedMode = normalizeAnnotateDeliveryMode(mode);
  const text = normalizeTranscript(transcript);
  const base = {
    mode: normalizedMode,
    saveFile: false,
    pasteImage: false,
    pasteText: "none",
    copyImageAndText: false,
    transcript: text,
    fellBackToFile: false,
  };

  if (normalizedMode === "clipboard") {
    return { ...base, copyImageAndText: true, outcome: "copied" };
  }

  if (normalizedMode === "save-file") {
    return { ...base, saveFile: true, pasteText: "path", outcome: "saved" };
  }

  // auto: terminals cannot take a pasted image, and v1 has no Linux image paste.
  if (isTerminal === true || platform === "linux") {
    return {
      ...base,
      saveFile: true,
      pasteText: "path",
      fellBackToFile: true,
      outcome: "saved",
    };
  }

  return {
    ...base,
    pasteImage: true,
    pasteText: text ? "transcript" : "none",
    outcome: "pasted",
  };
}

module.exports = {
  ANNOTATE_DELIVERY_MODES,
  DEFAULT_ANNOTATE_DELIVERY_MODE,
  normalizeAnnotateDeliveryMode,
  buildPathText,
  planAnnotateDelivery,
};
