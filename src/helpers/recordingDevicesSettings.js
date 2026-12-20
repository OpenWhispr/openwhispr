// The Sound dialog's Recording tab, where a microphone's exclusive-mode checkbox
// lives (#1138), exists only on Windows; macOS has nothing to open.
function openRecordingDevicesSettings() {
  return Promise.resolve({ success: false });
}

module.exports = { openRecordingDevicesSettings };
