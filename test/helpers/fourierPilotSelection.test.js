const test = require("node:test");
const assert = require("node:assert/strict");
const {
  fourierPreferenceKey,
  selectedFourierBatch,
  savedAudioFourierAccount,
  FOURIER_MODEL,
} = require("../../src/helpers/fourierPilotSelection.js");

test("cloud Fourier selection is opt-in, scoped to the account and explicit English", (t) => {
  const config = {
    success: true,
    managed: false,
    optionalBatchModelAccount: "a",
    optionalBatchModels: [{ id: FOURIER_MODEL, languages: ["en"] }],
  };
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => values.get(k) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const settings = { cloudTranscriptionMode: "openwhispr" };
  const use = (c = config, s = settings, l = "en-US") => selectedFourierBatch(c, s, l);
  assert.equal(use(), false);
  values.set(fourierPreferenceKey(config), "1");
  assert.equal(use(), true);
  for (const obj of [
    { managed: true },
    { optionalBatchModelAccount: "b" },
    { optionalBatchModels: [] },
    { success: false },
  ])
    assert.equal(use({ ...config, ...obj }), false);
  assert.equal(use(config, settings, "auto"), false);
  assert.equal(use(config, { cloudTranscriptionMode: "byok" }), false);
  assert.equal(use(config, { ...settings, useLocalWhisper: true }), false);
  assert.equal(savedAudioFourierAccount(settings, "a"), "a");
  assert.equal(savedAudioFourierAccount(settings, "b"), undefined);
  for (const hints of [
    { customDictionary: ["Amaya"] },
    { snippets: [{ trigger: "address", replacement: "123 Main St" }] },
    { sharedDictionaryHints: { space: [], workspace: ["Amaya"] } },
  ]) {
    assert.equal(savedAudioFourierAccount({ ...settings, ...hints }, "a"), undefined);
    assert.equal(use(config, { ...settings, ...hints }), false);
  }
});

test("an opted-in retry or chat take refreshes main's view of the offer, bounded in time", async (t) => {
  const { refreshFourierOffer } = require("../../src/helpers/fourierPilotSelection.js");
  const values = new Map([["openwhispr:fourier-english:a", "1"]]);
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => values.get(k) },
  });
  const getSttConfig = t.mock.fn(async () => ({ success: true }));
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { electronAPI: { getSttConfig } },
  });
  t.after(() => {
    for (const [name, previous] of [
      ["localStorage", previousStorage],
      ["window", previousWindow],
    ]) {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    }
  });
  const settings = { cloudTranscriptionMode: "openwhispr" };

  await refreshFourierOffer(settings, "a");
  assert.equal(getSttConfig.mock.callCount(), 1);
  // Not opted in, another lane, or a dictionary: nothing to refresh.
  await refreshFourierOffer(settings, "b");
  await refreshFourierOffer({ cloudTranscriptionMode: "byok" }, "a");
  await refreshFourierOffer({ ...settings, customDictionary: ["Amaya"] }, "a");
  assert.equal(getSttConfig.mock.callCount(), 1);

  // A failed or stalled lookup never blocks the upload.
  getSttConfig.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await refreshFourierOffer(settings, "a");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  getSttConfig.mock.mockImplementationOnce(() => new Promise(() => {}));
  const stalled = refreshFourierOffer(settings, "a");
  t.mock.timers.tick(3000);
  await stalled;
  assert.equal(getSttConfig.mock.callCount(), 3);
});
