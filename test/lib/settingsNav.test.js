const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/lib/settingsNav.ts");

const ids = (nav, group) => nav.filter((entry) => !group || entry.group === group).map((e) => e.id);

test("the nav lists every section in order, grouped", async () => {
  const { buildSettingsNav } = await load();

  const nav = buildSettingsNav();

  assert.deepEqual(ids(nav), [
    "general",
    "toneStyle",
    "hotkeys",
    "speechToText",
    "llms",
    "privacyData",
    "system",
    "help",
  ]);
  assert.deepEqual(
    nav.map((entry) => entry.group),
    ["general", "general", "general", "aiModels", "aiModels", "system", "system", "system"]
  );
});

test("Tone & Style sits right after Preferences", async () => {
  const { buildSettingsNav } = await load();

  const nav = ids(buildSettingsNav());

  assert.equal(nav[nav.indexOf("general") + 1], "toneStyle");
  assert.deepEqual(ids(buildSettingsNav(), "general"), ["general", "toneStyle", "hotkeys"]);
});

test("legacy AI aliases still resolve", async () => {
  const { buildSettingsNav, resolveSettingsSection, LEGACY_SUB_TAB } = await load();

  const nav = buildSettingsNav();

  assert.equal(resolveSettingsSection("agentMode", nav), "llms");
  assert.equal(resolveSettingsSection("transcription", nav), "speechToText");
  assert.equal(resolveSettingsSection("permissions", nav), "privacyData");
  assert.equal(resolveSettingsSection(undefined, nav), "general");
  assert.equal(resolveSettingsSection("noSuchSection", nav), "general");
  assert.equal(LEGACY_SUB_TAB.agentMode, "chatIntelligence");
});

test("a meeting's refusal opens Speech-to-Text on its Note Recording tab", async () => {
  const nav = await load();
  const { isProviderSettingsTarget } = await import("../../src/helpers/providerHttpErrors.js");

  assert.equal(isProviderSettingsTarget("noteRecording"), true);
  assert.equal(nav.SECTION_ALIASES.noteRecording, "speechToText");
  assert.equal(nav.LEGACY_SUB_TAB.noteRecording, "noteRecording");
});

test("Get help is the last system page, and old support links land on it", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  const nav = buildSettingsNav();
  assert.equal(nav.at(-1).id, "help");
  for (const requested of ["help", "support", "feedback"]) {
    assert.equal(resolveSettingsSection(requested, nav), "help");
  }
});
