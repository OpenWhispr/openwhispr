// Paste-time spacing: append a trailing space so the next dictation's paste
// doesn't run into this one. Kept pure so the rules stay unit-testable.
const { ENDS_WITH_UNSPACED_CJK } = require("../utils/transcriptJoiner");

function applySmartSpacing(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  if (/\s$/.test(text)) return text;
  if (ENDS_WITH_UNSPACED_CJK.test(text)) return text;
  return text + " ";
}

module.exports = { applySmartSpacing };
