const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/micDeviceSelection.js");

const mic = (deviceId, label) => ({ kind: "audioinput", deviceId, label });

test("uses the saved device ID while it is still available", async () => {
  const { resolveMicDeviceSelection } = await load();
  const device = mic("saved-id", "Studio Mic");

  assert.deepEqual(resolveMicDeviceSelection([device], "saved-id", "Studio Mic"), {
    device,
    status: "exact",
  });
});

test("remaps a stale ID when exactly one microphone has the saved label", async () => {
  const { resolveMicDeviceSelection } = await load();
  const device = mic("new-id", "Studio Mic");

  assert.deepEqual(resolveMicDeviceSelection([device], "old-id", "Studio Mic"), {
    device,
    status: "remapped",
  });
});

test("does not guess when multiple microphones have the saved label", async () => {
  const { resolveMicDeviceSelection } = await load();

  assert.deepEqual(
    resolveMicDeviceSelection(
      [mic("first", "USB Audio"), mic("second", "USB Audio")],
      "old-id",
      "USB Audio"
    ),
    { device: null, status: "ambiguous" }
  );
});

test("keeps an unplugged microphone preference unresolved", async () => {
  const { resolveMicDeviceSelection } = await load();

  assert.deepEqual(resolveMicDeviceSelection([], "old-id", "Studio Mic"), {
    device: null,
    status: "missing",
  });
});

test("does not remap a stale ID without a saved label", async () => {
  const { resolveMicDeviceSelection } = await load();

  assert.deepEqual(resolveMicDeviceSelection([mic("new-id", "Studio Mic")], "old-id", ""), {
    device: null,
    status: "missing",
  });
});

test("ignores non-input devices when remapping", async () => {
  const { resolveMicDeviceSelection } = await load();
  const output = { kind: "audiooutput", deviceId: "speaker", label: "Studio Mic" };

  assert.deepEqual(resolveMicDeviceSelection([output], "old-id", "Studio Mic"), {
    device: null,
    status: "missing",
  });
});

test("treats an empty or Chromium alias saved ID as the system default", async () => {
  const { resolveMicDeviceSelection } = await load();
  const inputs = [
    mic("default", "Default - Studio Mic"),
    mic("communications", "Communications - Studio Mic"),
    mic("mic", "Studio Mic"),
  ];

  assert.deepEqual(resolveMicDeviceSelection(inputs, "", ""), {
    device: null,
    status: "default",
  });
  assert.deepEqual(resolveMicDeviceSelection(inputs, "communications", "Studio Mic"), {
    device: null,
    status: "default",
  });
});

test("falls back to normalized label matching when OS prefix/suffix formatting changes", async () => {
  const { resolveMicDeviceSelection } = await load();
  const airpods = mic("new-airpods-id", "AirPods Pro");
  const shure = mic("new-shure-id", "Default - Shure MV7");
  const macbook = mic("new-macbook-id", "MacBook Pro Microphone (Built-in)");

  assert.deepEqual(
    resolveMicDeviceSelection([airpods], "old-airpods-id", "AirPods Pro (Bluetooth)"),
    { device: airpods, status: "remapped" }
  );
  assert.deepEqual(resolveMicDeviceSelection([shure], "old-shure-id", "Shure MV7"), {
    device: shure,
    status: "remapped",
  });
  assert.deepEqual(
    resolveMicDeviceSelection([macbook], "old-macbook-id", "MacBook Pro Microphone"),
    { device: macbook, status: "remapped" }
  );
});

test("prioritizes an exact label match over a normalized label match", async () => {
  const { resolveMicDeviceSelection } = await load();
  const bluetooth = mic("bt-id", "AirPods (Bluetooth)");
  const plain = mic("plain-id", "AirPods");

  assert.deepEqual(resolveMicDeviceSelection([plain, bluetooth], "old-id", "AirPods (Bluetooth)"), {
    device: bluetooth,
    status: "remapped",
  });
});

test("marks multiple devices sharing a normalized label as ambiguous", async () => {
  const { resolveMicDeviceSelection } = await load();
  const devices = [mic("bt-id", "AirPods (Bluetooth)"), mic("default-id", "Default - AirPods")];

  assert.deepEqual(resolveMicDeviceSelection(devices, "old-id", "AirPods"), {
    device: null,
    status: "ambiguous",
  });
});

test("treats a suffix-only saved label with empty normalized text as missing", async () => {
  const { resolveMicDeviceSelection } = await load();

  assert.deepEqual(
    resolveMicDeviceSelection([mic("new-id", "(Bluetooth)")], "old-id", "(Built-in)"),
    { device: null, status: "missing" }
  );
});
