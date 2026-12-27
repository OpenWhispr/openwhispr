const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/micStartError.js");
const named = (name, message = "boom") => Object.assign(new Error(message), { name });

test("a microphone another app holds is MIC_IN_USE, with the exclusive-mode advice only on Windows", async () => {
  const { describeMicStartError } = await load();
  for (const [name, message] of [
    ["NotReadableError", "Device in use"],
    ["NotReadableError", "Audio capture device already in use"],
    ["TrackStartError", "Device in use"],
  ]) {
    const error = named(name, message);
    assert.deepEqual(describeMicStartError(error, "win32"), {
      code: "MIC_IN_USE",
      messageKey: "hooks.audioRecording.errorDescriptions.micInUseWindows",
    });
    for (const platform of ["darwin", "linux"]) {
      assert.equal(
        describeMicStartError(error, platform).messageKey,
        "hooks.audioRecording.errorDescriptions.micInUse"
      );
    }
  }
});

test("capture and socket failures do not diagnose microphone contention", async () => {
  const { describeMicStartError } = await load();
  for (const [name, message] of [
    ["NotReadableError", "Socket for audio capture device closed"],
    ["NotReadableError", "Failed to access audio capture device"],
    ["TrackStartError", ""],
  ]) {
    assert.deepEqual(describeMicStartError(new DOMException(message, name), "win32"), {
      code: "MIC_UNAVAILABLE",
      messageKey: "hooks.audioRecording.noAudio.description",
    });
  }
});

test("denied, missing and muted microphones each get their own code", async () => {
  const { describeMicStartError } = await load();
  const cases = [
    ["NotAllowedError", "MIC_PERMISSION_DENIED", "micPermissionDenied"],
    ["PermissionDeniedError", "MIC_PERMISSION_DENIED", "micPermissionDenied"],
    ["NotFoundError", "MIC_NOT_FOUND", "micNotFound"],
    ["DevicesNotFoundError", "MIC_NOT_FOUND", "micNotFound"],
    ["MicUnusableError", "MIC_MUTED", "micMuted"],
  ];
  for (const [name, code, key] of cases) {
    const report = describeMicStartError(named(name), "win32");
    assert.equal(report.code, code, name);
    assert.equal(report.messageKey, `hooks.audioRecording.errorDescriptions.${key}`, name);
  }
});

test("a failure that isn't the microphone's is left to the caller", async () => {
  const { describeMicStartError } = await load();
  assert.equal(describeMicStartError(new Error("socket closed"), "win32"), null);
  assert.equal(describeMicStartError(named("OverconstrainedError"), "win32"), null);
  assert.equal(describeMicStartError(undefined, "win32"), null);
});
