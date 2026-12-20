const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/hotkeyPresentation.ts");

test("Globe/Fn renders as one reusable physical key", async () => {
  const { getHotkeyKeycaps } = await load();

  assert.deepEqual(getHotkeyKeycaps("GLOBE"), [
    { id: "Globe/Fn-0", label: "fn", symbol: "◎", icon: "globe" },
  ]);
});

test("compound shortcuts produce ordered keycaps and readable instructions", async () => {
  const { formatHotkeyInstruction, getHotkeyKeycaps } = await load();

  assert.deepEqual(
    getHotkeyKeycaps("Control+Shift+K").map(({ label }) => label),
    ["control", "Shift", "k"]
  );
  assert.equal(formatHotkeyInstruction("Control+Shift+K"), "Ctrl + Shift + K");
});

test("onboarding recommends Right Option first, followed by Globe/Fn and Ctrl + R", async () => {
  const {
    DEFAULT_ASSISTANT_ONBOARDING_HOTKEY,
    formatRecommendedHotkey,
    getRecommendedDictationHotkeys,
  } = await load();

  assert.deepEqual(getRecommendedDictationHotkeys().map(formatRecommendedHotkey), [
    "Right Option",
    "Globe/Fn",
    "Ctrl + R",
  ]);
  assert.equal(DEFAULT_ASSISTANT_ONBOARDING_HOTKEY, "CommandOrControl+Shift+Space");
  assert.equal(formatRecommendedHotkey(DEFAULT_ASSISTANT_ONBOARDING_HOTKEY), "Cmd + Shift + Space");
});

test("the dictation step never opens on a chord that would overwrite the user's own", async () => {
  const { resolveOnboardingDictationHotkey } = await load();
  const resolve = (savedHotkey, confirmed) =>
    resolveOnboardingDictationHotkey({
      savedHotkey,
      platformDefault: "GLOBE",
      confirmed,
    });

  // Nothing of the user's to lose: main auto-registers and persists GLOBE before
  // onboarding runs, so an unconfirmed one is not a choice anybody made.
  assert.equal(resolve("", false), "RightOption");
  assert.equal(resolve("", true), "RightOption");
  assert.equal(resolve("GLOBE", false), "RightOption");

  // A chord the user accepted on the hotkey step survives, and so does any chord
  // that isn't the platform default. finalizeOnboarding re-registers whatever this
  // returns, so substituting here would erase it. parseOnboardingSession infers
  // `confirmed` for sessions written before the flag existed.
  assert.equal(resolve("Control+Shift+D", false), "Control+Shift+D");
  assert.equal(resolve("Control+Shift+D", true), "Control+Shift+D");
  assert.equal(resolve("GLOBE", true), "GLOBE");
});

test("the assistant step keeps a saved chord and otherwise offers the opt-in default", async () => {
  const { DEFAULT_ASSISTANT_ONBOARDING_HOTKEY, resolveOnboardingAssistantHotkey } = await load();

  // voiceAgentKey is opt-in with no platform default, so anything saved is the
  // user's own pick and nothing may substitute for it.
  assert.equal(resolveOnboardingAssistantHotkey("Alt+Space"), "Alt+Space");
  assert.equal(
    resolveOnboardingAssistantHotkey(DEFAULT_ASSISTANT_ONBOARDING_HOTKEY),
    DEFAULT_ASSISTANT_ONBOARDING_HOTKEY
  );
  assert.equal(resolveOnboardingAssistantHotkey(""), DEFAULT_ASSISTANT_ONBOARDING_HOTKEY);
});

test("a side-specific modifier keeps its glyph and says which side in the label", async () => {
  const { getHotkeyKeycaps } = await load();

  const caps = getHotkeyKeycaps("RightOption");
  assert.equal(caps.length, 1);
  assert.equal(caps[0].symbol, "\u2325");
  assert.match(caps[0].label, /^right (option|alt)$/);
});

test("a mouse binding gets a glyph instead of printing its label into the symbol slot", async () => {
  const { getHotkeyKeycaps } = await load();

  assert.deepEqual(getHotkeyKeycaps("MouseButton4"), [
    { id: "Mouse Button 4-0", label: "mouse 4", symbol: "\u21f1" },
  ]);
});
