const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/macAppControl.ts");

test("the renderer matches the main process on when the app picker starts", async () => {
  const { isAppControlPickerVersion } = await load();
  const { usesAppControlPicker } = require("../../src/helpers/macAppControl");
  for (const version of [
    "27.3",
    "27.3.0",
    "27.3.1",
    "27.10",
    "28.0",
    "27.2",
    "27.2.9",
    "27",
    "26.6.2",
    "",
    undefined,
  ]) {
    assert.equal(
      isAppControlPickerVersion(version),
      usesAppControlPicker(version),
      String(version)
    );
  }
});
