const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/sanitizeGeneratedTitle.ts");

test("strips wrapping ASCII quotes", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('"Weekly standup"'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("'Weekly standup'"), "Weekly standup");
});

test("strips wrapping typographic quotes", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle("“Weekly standup”"), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("‘Weekly standup’"), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("«Weekly standup»"), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("»Wochenmeeting«"), "Wochenmeeting");
  assert.equal(sanitizeGeneratedTitle("„Wochenmeeting“"), "Wochenmeeting");
  assert.equal(sanitizeGeneratedTitle("„Spotkanie”"), "Spotkanie");
  assert.equal(sanitizeGeneratedTitle("‚Wochenmeeting‘"), "Wochenmeeting");
  assert.equal(sanitizeGeneratedTitle("‚Wochenmeeting’"), "Wochenmeeting");
  assert.equal(sanitizeGeneratedTitle("”Veckomöte”"), "Veckomöte");
  assert.equal(sanitizeGeneratedTitle("»Viikkopalaveri»"), "Viikkopalaveri");
  assert.equal(sanitizeGeneratedTitle("「週次ミーティング」"), "週次ミーティング");
  assert.equal(sanitizeGeneratedTitle("『週次ミーティング』"), "週次ミーティング");
  assert.equal(sanitizeGeneratedTitle("《周会纪要》"), "周会纪要");
});

test("peels stacked wrappers left by mixed quote styles", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('"“Weekly standup”"'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle('"“Plan to ship 「v2」"'), "“Plan to ship 「v2」");
});

test("keeps inner apostrophes and elisions", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle("Don't stop meeting"), "Don't stop meeting");
  assert.equal(sanitizeGeneratedTitle("'Don't stop meeting'"), "Don't stop meeting");
  assert.equal(sanitizeGeneratedTitle("Workin’"), "Workin’");
  assert.equal(sanitizeGeneratedTitle("’Tis the Season"), "’Tis the Season");
  assert.equal(sanitizeGeneratedTitle("’Tis Workin’"), "’Tis Workin’");
});

test("strips a wrapper whose two marks are of different styles", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('"Weekly standup”'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle('“Weekly standup"'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("‘Weekly standup'"), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("'Weekly standup’"), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle('„Wochenmeeting"'), "Wochenmeeting");
  assert.equal(sanitizeGeneratedTitle('"Don’t stop meeting”'), "Don’t stop meeting");
});

test("keeps two quoted phrases at the ends intact", async () => {
  const { sanitizeGeneratedTitle } = await load();
  for (const title of [
    "“Alpha” vs “Beta”",
    '"Alpha" and "Beta"',
    "„Alpha“ und „Beta“",
    "« Alpha » et « Beta »",
    "”Alfa” och ”Beta”",
    "「A」と「B」",
    "“Alpha” vs 「Beta」",
  ]) {
    assert.equal(sanitizeGeneratedTitle(title), title);
    assert.equal(sanitizeGeneratedTitle(`"${title}"`), title);
  }
});

test("strips a wrapper around a quoted phrase", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('"The "Atlas" review"'), 'The "Atlas" review');
  assert.equal(sanitizeGeneratedTitle('"Feedback on "Atlas""'), 'Feedback on "Atlas"');
  assert.equal(sanitizeGeneratedTitle('""Atlas" planning"'), '"Atlas" planning');
  assert.equal(sanitizeGeneratedTitle("“Feedback on “Atlas””"), "Feedback on “Atlas”");
  assert.equal(sanitizeGeneratedTitle("„Das “Atlas” Projekt”"), "Das “Atlas” Projekt");
  assert.equal(sanitizeGeneratedTitle('"关于"项目"的会议"'), '关于"项目"的会议');
  assert.equal(sanitizeGeneratedTitle('"27" monitor setup"'), '27" monitor setup');
});

test("preserves mismatched quote ends", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle("“Plan to ship 「v2」"), "“Plan to ship 「v2」");
});

test("keeps a quoted phrase at one end intact", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle("Feedback on “Project X”"), "Feedback on “Project X”");
  assert.equal(sanitizeGeneratedTitle("“Q3” Planning Notes"), "“Q3” Planning Notes");
  assert.equal(sanitizeGeneratedTitle("Discussing «Le Projet»"), "Discussing «Le Projet»");
});

test("strips an unterminated wrapper with no counterpart", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('"Weekly standup'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle('Weekly standup"'), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle("«Réunion"), "Réunion");
  assert.equal(sanitizeGeneratedTitle('"Don’t stop meeting'), "Don’t stop meeting");
});

test("trims whitespace around wrapping quotes", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle('  "Weekly standup"  '), "Weekly standup");
  assert.equal(sanitizeGeneratedTitle('" Weekly standup "'), "Weekly standup");
});

test("rejects empty or overlong titles after stripping", async () => {
  const { sanitizeGeneratedTitle } = await load();
  assert.equal(sanitizeGeneratedTitle(""), "");
  assert.equal(sanitizeGeneratedTitle('""'), "");
  assert.equal(sanitizeGeneratedTitle('"'), "");
  assert.equal(sanitizeGeneratedTitle('“"'), "");
  assert.equal(sanitizeGeneratedTitle("a".repeat(100)), "");
  assert.equal(sanitizeGeneratedTitle("short"), "short");
});
