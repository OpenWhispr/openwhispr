const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/lib/githubStarNudge.ts");

test("local dictation is asked after 10 dictations, everyone else after 50", async () => {
  const { githubStarNudge } = await load();

  assert.equal(githubStarNudge(9, true), null);
  assert.equal(githubStarNudge(10, true), "local");
  assert.equal(githubStarNudge(49, false), null);
  assert.equal(githubStarNudge(50, false), "general");
  assert.equal(githubStarNudge(500, true), "local");
});
