const test = require("node:test");
const assert = require("node:assert/strict");

test("only a note in a known Private space, unshared, is read by the user alone", async () => {
  const { noteAudience, othersCanRead } = await import("../../src/services/tools/noteAudience.ts");
  const privateSpace = { kind: "private", name: "Private" };
  const team = { kind: "team", name: "Engineering" };
  const plain = { is_shared: 0, share_token: null, cloud_id: null };

  assert.deepEqual(noteAudience(privateSpace, plain), { kind: "private" });
  assert.equal(othersCanRead(noteAudience(privateSpace, plain)), false);
  assert.deepEqual(noteAudience(team, plain), { kind: "team", spaceName: "Engineering" });
  assert.deepEqual(noteAudience(team), { kind: "team", spaceName: "Engineering" });
  for (const shared of [
    { ...plain, is_shared: 1 },
    { ...plain, share_token: "tok" },
    // A note that just left a team: teammates read its server row until the retraction lands.
    { ...plain, left_team: 1, cloud_id: "cloud-1" },
  ]) {
    assert.deepEqual(noteAudience(privateSpace, shared), { kind: "shared" });
  }
  // A space the app can't place asks first.
  assert.deepEqual(noteAudience(undefined, plain), { kind: "unknown" });
  assert.equal(othersCanRead(noteAudience(undefined, plain)), true);
});

test("hidden and reordering characters are shown by code point; joiners and breaks stay", async () => {
  const { revealHiddenCharacters } = await import("../../src/utils/revealHiddenCharacters.ts");
  assert.equal(
    revealHiddenCharacters("a\u202Eb\u2066c\u200Bd\u00ADe\u0007f"),
    "a⟨U+202E⟩b⟨U+2066⟩c⟨U+200B⟩d⟨U+00AD⟩e⟨U+0007⟩f"
  );
  assert.equal(revealHiddenCharacters("one\r\ntwo\tthree"), "one\ntwo\tthree");
  assert.equal(revealHiddenCharacters("👩\u200D💻 \u200C"), "👩\u200D💻 \u200C");
  assert.equal(revealHiddenCharacters("x\u2028y"), "x⟨U+2028⟩y");
});
