const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = ts.createSourceFile(
  "UploadAudioView.tsx",
  fs.readFileSync(path.join(__dirname, "../../src/components/notes/UploadAudioView.tsx"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let generateUploadTitle;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "generateTitle") {
    generateUploadTitle = ts.transpileModule(`(${node.initializer.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(generateUploadTitle);

test("upload title generation uses the noteFormatting route and skips text-edit cleanup models", async () => {
  const { selectResolvedNoteFormatting } = await import("../../src/stores/settingsStore.ts");
  const resolvedWithTextEditCleanup = selectResolvedNoteFormatting({
    enterpriseSetupMode: "manual",
    noteFormattingMode: "local",
    noteFormattingProvider: "",
    noteFormattingModel: "",
    cleanupMode: "local",
    cleanupProvider: "local",
    cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
  });
  assert.equal(resolvedWithTextEditCleanup.model, "");

  const calls = [];
  const run = (noteFormatting) =>
    vm.runInNewContext(generateUploadTitle, {
      getSettings: () => ({ autoGenerateNoteTitle: true }),
      noteFormatting,
      generateNoteTitle: async (text, model, config) => {
        calls.push({ text, model, config });
        return "Generated";
      },
    });

  assert.equal(
    await run({ isCloudMode: false, modelId: resolvedWithTextEditCleanup.model })(
      "Transcript",
      "req-1"
    ),
    ""
  );
  assert.equal(calls.length, 0);

  assert.equal(
    await run({ isCloudMode: false, modelId: "qwen3-4b-q4_k_m" })("Transcript", "req-2"),
    "Generated"
  );
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { text: "Transcript", model: "qwen3-4b-q4_k_m", config: { requestId: "req-2" } },
  ]);
});
