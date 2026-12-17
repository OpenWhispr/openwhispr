const test = require("node:test");
const assert = require("node:assert/strict");
const {
  dictionaryRows,
  filterRows,
} = require("../../src/components/dictionary/dictionaryViewModel.ts");

const words = (rows) => rows.map((row) => row.word);

test("search is a case-insensitive substring match", () => {
  const rows = dictionaryRows(["OpenWhispr", "Supabase", "Whisperer"], "az");
  assert.deepEqual(words(filterRows(rows, " WHISP ")), ["OpenWhispr", "Whisperer"]);
});

test("an empty search keeps every row", () => {
  const rows = dictionaryRows(["beta", "Alpha"], "az");
  assert.equal(filterRows(rows, "  "), rows);
});

test("sort: a-z and z-a ignore case", () => {
  const personal = ["banana", "Apple", "cherry", "Zulu"];
  assert.deepEqual(words(dictionaryRows(personal, "az")), ["Apple", "banana", "cherry", "Zulu"]);
  assert.deepEqual(words(dictionaryRows(personal, "za")), ["Zulu", "cherry", "banana", "Apple"]);
});

test("newest and oldest order words by when they were added", () => {
  const personal = ["Zulu", "Mike", "Alpha"];
  assert.deepEqual(words(dictionaryRows(personal, "newest")), ["Alpha", "Mike", "Zulu"]);
  assert.deepEqual(words(dictionaryRows(personal, "oldest")), ["Zulu", "Mike", "Alpha"]);
});

test("filterRows keeps the sorted order", () => {
  const sorted = dictionaryRows(["beta", "Alpha", "alphabet"], "az");
  assert.deepEqual(words(filterRows(sorted, "ALPHA")), ["Alpha", "alphabet"]);
});

test("case variants of a word get their own row keys", () => {
  const rows = dictionaryRows(["Supabase", "supabase"], "az");
  assert.equal(new Set(rows.map((row) => row.key)).size, 2);
});
