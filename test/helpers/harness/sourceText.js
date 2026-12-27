const fs = require("node:fs");
const path = require("node:path");

// Reads a repo file as text with LF line endings, for tests that search or
// slice source by "\n" markers. A Windows checkout with core.autocrlf=true
// writes CRLF, which those markers would never match.
function readSource(relativePath) {
  return fs
    .readFileSync(path.join(__dirname, "../../..", relativePath), "utf8")
    .replace(/\r\n/g, "\n");
}

module.exports = { readSource };
