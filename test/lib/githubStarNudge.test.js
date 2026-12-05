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

test("the sidebar never shows the star card beside another card", async () => {
  const { sidebarCards } = await load();
  const base = { upsell: "show", upgradeDismissed: false, limitReached: false };

  // A local dictation user sees the star card in place of the Pro pitch.
  assert.deepEqual(sidebarCards({ ...base, nudge: "local" }), { star: true, upgrade: false });
  // Anyone else keeps the Pro pitch until it is dismissed or not offered.
  assert.deepEqual(sidebarCards({ ...base, nudge: "general" }), { star: false, upgrade: true });
  assert.deepEqual(sidebarCards({ ...base, nudge: "general", upgradeDismissed: true }), {
    star: true,
    upgrade: false,
  });
  assert.deepEqual(sidebarCards({ ...base, nudge: "general", upsell: "hide" }), {
    star: true,
    upgrade: false,
  });
  // While the plan is unknown the general card waits, so it never flashes before the pitch.
  assert.deepEqual(sidebarCards({ ...base, nudge: "general", upsell: "unknown" }), {
    star: false,
    upgrade: false,
  });
  // The limit banner wins over both.
  for (const nudge of ["local", "general"]) {
    assert.deepEqual(sidebarCards({ ...base, nudge, limitReached: true }), {
      star: false,
      upgrade: false,
    });
  }
  assert.deepEqual(sidebarCards({ ...base, nudge: null }), { star: false, upgrade: true });
});
