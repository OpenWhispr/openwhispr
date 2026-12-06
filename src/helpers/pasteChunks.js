// Some terminal apps collapse a large paste into a placeholder. Claude Code, for
// one, shows "[Pasted text #1]" for a paste over 800 characters or with more than
// two line breaks, so a long dictation can no longer be read or corrected before
// it is sent (#3602). Pasted in pieces under both limits, it stays inline. The
// character limit keeps a margin below 800.
const PASTE_CHUNK_MAX_CHARS = 700;
const PASTE_CHUNK_MAX_LINE_BREAKS = 2;
// Each piece waits for the target to read the one before it, so a text that needs
// more pieces is pasted whole, as before, and a paste never waits more than ~3 s.
const PASTE_CHUNK_MAX_PIECES = 20;

const LINE_BREAK = /\r\n|\r|\n/g;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

// Splits text into pieces of at most maxChars UTF-16 units and maxLineBreaks line
// breaks that join back to exactly the input. A piece ends after its last line
// break or space that fits, and is cut hard only inside a run without either,
// never inside a surrogate pair or between \r and \n.
function splitPasteChunks(
  text,
  { maxChars = PASTE_CHUNK_MAX_CHARS, maxLineBreaks = PASTE_CHUNK_MAX_LINE_BREAKS } = {}
) {
  if (typeof text !== "string" || text.length === 0) return [text];
  const limitChars = Math.max(2, Math.floor(maxChars));
  const limitBreaks = Math.max(1, Math.floor(maxLineBreaks));

  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limitChars, text.length);
    let endsAtBreak = false;

    // Stop after the last line break the piece may hold when another one follows.
    const lineBreak = new RegExp(LINE_BREAK.source, "g");
    lineBreak.lastIndex = start;
    let breaks = 0;
    let afterLastAllowedBreak = -1;
    let match;
    while ((match = lineBreak.exec(text)) && match.index < end) {
      breaks += 1;
      if (breaks > limitBreaks) {
        end = afterLastAllowedBreak;
        endsAtBreak = true;
        break;
      }
      afterLastAllowedBreak = match.index + match[0].length;
    }

    if (!endsAtBreak && end < text.length) {
      let cut = -1;
      for (let index = end - 1; index > start; index--) {
        const char = text[index];
        if (char === "\r" && text[index + 1] === "\n") continue;
        if (/\s/.test(char)) {
          cut = index + 1;
          break;
        }
      }
      if (cut > start) {
        end = cut;
      } else {
        if (isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
        if (text[end - 1] === "\r" && text[end] === "\n") end -= 1;
      }
    }

    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

module.exports = {
  splitPasteChunks,
  PASTE_CHUNK_MAX_CHARS,
  PASTE_CHUNK_MAX_LINE_BREAKS,
  PASTE_CHUNK_MAX_PIECES,
};
