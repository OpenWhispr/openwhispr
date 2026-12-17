const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/services/tools/dictionaryTool.ts");

function harness(words) {
  const calls = [];
  return {
    calls,
    actions: {
      getDictionary: () => words,
      updateDictionary: (changes) => calls.push(changes),
    },
  };
}

test("adds new words and removes existing ones case-insensitively in one call", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["OpenWhispr", "Parakeat"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ add: [" Parakeet ", "Orukeet"], remove: ["parakeat"] });

  assert.deepEqual(calls, [{ add: ["Parakeet", "Orukeet"], remove: ["Parakeat"] }]);
  assert.deepEqual(result, {
    success: true,
    data: {
      added: ["Parakeet", "Orukeet"],
      removed: ["Parakeat"],
      alreadyPresent: [],
      notFound: [],
    },
    displayText: 'Added "Parakeet", "Orukeet"; Removed "Parakeat"',
  });
});

test("words already present are reported instead of re-added", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["OpenWhispr"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ add: ["openwhispr"] });

  assert.equal(calls.length, 0);
  assert.equal(result.success, false);
  assert.equal(result.displayText, 'Already in the dictionary: "openwhispr"');
});

test("removing a word that is not there fails without writing", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["OpenWhispr"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ remove: ["Whisper"] });

  assert.equal(calls.length, 0);
  assert.deepEqual(result, {
    success: false,
    data: null,
    displayText: 'Not in the dictionary: "Whisper"',
  });
});

test("the tool is a write tool", async () => {
  const { createUpdateDictionaryTool } = await load();
  const tool = createUpdateDictionaryTool(harness([]).actions);
  assert.equal(tool.name, "update_dictionary");
  assert.equal(tool.readOnly, false);
});

test("a word in the dictionary is removed case-insensitively", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["Orukeet"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ remove: ["orukeet"] });

  assert.deepEqual(calls, [{ add: [], remove: ["Orukeet"] }]);
  assert.deepEqual(result.data.removed, ["Orukeet"]);
});

test("a case-only respelling of a personal word removes it and adds the new spelling", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["Acme"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ remove: ["Acme"], add: ["ACME"] });

  assert.deepEqual(calls, [{ add: ["ACME"], remove: ["Acme"] }]);
  assert.equal(result.success, true);
});

test("words match on NFC-normalised keys", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["Café"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ add: ["CAFÉ"] });

  assert.equal(calls.length, 0);
  assert.equal(result.displayText, 'Already in the dictionary: "CAFÉ"');
});

test("a removal names the stored spelling, so an NFD-stored word is really removed", async () => {
  const { createUpdateDictionaryTool } = await load();
  const stored = "Cafe\u0301";
  const { actions, calls } = harness([stored, "Other"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ remove: ["caf\u00E9"] });

  assert.deepEqual(calls, [{ add: [], remove: [stored] }]);
  assert.deepEqual(result.data.removed, [stored]);
  // The store matches removals by toLowerCase, which the stored spelling satisfies.
  assert.ok(
    calls[0].remove.every((word) =>
      [stored].map((w) => w.toLowerCase()).includes(word.toLowerCase())
    )
  );
});

test("list_dictionary returns the dictionary's words and filters them by query", async () => {
  const { createListDictionaryTool } = await load();
  const { actions } = harness(["OpenWhispr", "Kubernetes"]);
  const tool = createListDictionaryTool(actions);
  assert.equal(tool.readOnly, true);

  const all = await tool.execute({});
  assert.equal(all.success, true);
  assert.equal(all.displayText, "Dictionary: 2 words");
  assert.equal(JSON.parse(all.data).count, 2);

  const filtered = await tool.execute({ query: "whispr" });
  assert.deepEqual(JSON.parse(filtered.data).words, ["OpenWhispr"]);
});

test("update_dictionary replace edits existing entries and reports missing targets without adding", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["Parakeat", "Acme"]);
  const tool = createUpdateDictionaryTool(actions);

  const edited = await tool.execute({
    replace: [
      { from: "parakeat", to: "Parakeet" },
      { from: "Acme", to: "ACME" },
    ],
  });
  assert.equal(edited.success, true);
  assert.deepEqual(calls, [{ add: ["Parakeet", "ACME"], remove: ["Parakeat", "Acme"] }]);

  const missing = await tool.execute({
    replace: [{ from: "NonExistent", to: "ShouldNotAdd" }],
  });
  assert.equal(missing.success, false);
  assert.equal(calls.length, 1);
  assert.equal(missing.displayText, 'Not in the dictionary: "NonExistent"');
});
