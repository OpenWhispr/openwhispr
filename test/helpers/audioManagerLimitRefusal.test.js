const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// A batch upload refused at the weekly Cloud limit tells the dictation pill
// whether History kept the recording, which a retry there can transcribe.
const RECORDING = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
const CLOUD = {
  useLocalWhisper: false,
  cloudTranscriptionMode: "openwhispr",
  isSignedIn: true,
  dataRetentionEnabled: true,
  audioRetentionDays: 30,
};

test("a batch upload refused at the weekly limit says whether History kept it", async (t) => {
  const { createManager, setSettings } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-limit-refusal-test-",
    settingsKey: "__limitRefusalSettings",
    settings: CLOUD,
  });

  const refuse = async (error) => {
    const reports = [];
    const saved = [];
    const manager = createManager({
      isProcessing: true,
      _localSpeechGateState: null,
      pendingAssistantConversation: null,
      pendingSelectionEdit: null,
      lastAudioBlob: RECORDING,
      getEffectiveSttLanguage: () => "en-US",
      processWithOpenWhisprCloud: async () => {
        throw error;
      },
      onStateChange: () => {},
      onNoAudio: () => {},
      onError: (report) => reports.push(report),
      saveFailedTranscription: (message, code) => saved.push(code),
    });
    await manager.processAudio(RECORDING);
    return { reports, saved };
  };
  const limitError = () =>
    Object.assign(new Error("Weekly Cloud word limit reached"), { code: "LIMIT_REACHED" });

  await t.test("kept with its audio", async () => {
    setSettings(CLOUD);
    const { reports, saved } = await refuse(limitError());
    assert.equal(reports.length, 1);
    assert.equal(reports[0].code, "LIMIT_REACHED");
    assert.equal(reports[0].recordingKept, true);
    assert.deepEqual(saved, ["LIMIT_REACHED"]);
  });

  for (const [name, settings] of [
    ["history off", { ...CLOUD, dataRetentionEnabled: false }],
    ["audio not kept", { ...CLOUD, audioRetentionDays: 0 }],
  ]) {
    await t.test(`not kept: ${name}`, async () => {
      setSettings(settings);
      const { reports } = await refuse(limitError());
      assert.equal(reports[0].recordingKept, false);
    });
  }

  await t.test("other failures are reported as before", async () => {
    setSettings(CLOUD);
    const { reports } = await refuse(
      Object.assign(new Error("Request timed out"), { code: "SERVER_ERROR" })
    );
    assert.equal(reports[0].code, "SERVER_ERROR");
    assert.equal("recordingKept" in reports[0], false);
  });
});
