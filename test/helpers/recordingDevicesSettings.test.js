const test = require("node:test");
const assert = require("node:assert/strict");

const { openRecordingDevicesSettings } = require("../../src/helpers/recordingDevicesSettings");

test("there is no recording devices dialog to open", async () => {
  assert.deepEqual(await openRecordingDevicesSettings(), { success: false });
});
