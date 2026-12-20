const test = require("node:test");
const assert = require("node:assert/strict");

const windowConfig = require("../../src/helpers/windowConfig.js");

test("onboarding sizing does not resize the normal control panel", () => {
  assert.deepEqual(
    {
      width: windowConfig.CONTROL_PANEL_CONFIG.width,
      height: windowConfig.CONTROL_PANEL_CONFIG.height,
    },
    { width: 1200, height: 800 }
  );
  assert.deepEqual(windowConfig.ONBOARDING_WINDOW_SIZES.COMPACT, { width: 480, height: 624 });
  assert.deepEqual(windowConfig.ONBOARDING_WINDOW_SIZES.EXPANDED, { width: 1000, height: 740 });
  assert.deepEqual(windowConfig.ONBOARDING_WINDOW_SIZES.LOCAL_SETUP, {
    width: 1000,
    height: 840,
  });
});
