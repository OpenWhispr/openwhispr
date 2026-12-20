const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..");
const SOURCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".swift", ".c"]);

function sourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "dist" && entry.name !== "node_modules") files.push(...sourceFiles(full));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

const appSources = () =>
  [
    ...sourceFiles(path.join(ROOT, "src")),
    path.join(ROOT, "main.js"),
    path.join(ROOT, "preload.js"),
  ].map((file) => ({ file: path.relative(ROOT, file), text: fs.readFileSync(file, "utf8") }));

test("app data lives under LocalWhispr's cache folder, never OpenWhispr's", () => {
  const offenders = appSources()
    .filter(({ text }) =>
      /["']\.cache["'],\s*["']openwhispr["']|\.cache[/\\]+openwhispr/i.test(text)
    )
    .map(({ file }) => file);

  assert.deepEqual(offenders, []);
});
