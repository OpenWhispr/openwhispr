const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const { deferred } = require("./harness/deferred");

const RAW = "hey are you around this evening thinking coffee around six";

// Tone & Style classifies the dictation's app at recording start and the
// cleanup request carries the tone picked for that kind of app.
test("dictation cleanup carries the tone for the app it was captured in", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-tone-style-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    isSignedIn: true,
    useCleanupModel: true,
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
    dataRetentionEnabled: true,
    toneStyleEnabled: true,
    toneStyles: { personal: "very_casual", work: "casual", email: "excited", other: "formal" },
  });
  const transcribeOpts = [];
  window.electronAPI.cloudTranscribe = async (_audio, opts) => {
    transcribeOpts.push(opts);
    return { success: true, text: RAW };
  };
  let capturedCategory;
  window.electronAPI.captureDictationAppCategory = async () => capturedCategory;
  const reasonRequests = [];
  window.electronAPI.cloudReason = async (_text, options) => {
    reasonRequests.push(options);
    return { success: true, text: "hey u around this evening? thinking coffee around 6 lmk" };
  };
  const createManager = () =>
    Object.assign(Object.create(AudioManager.prototype), {
      voiceAgentRequested: false,
      translationRequested: false,
      pendingCleanupFailure: null,
      getEffectiveSttLanguage: () => "en",
      getWhisperPrompt: () => null,
      isDictionaryEcho: () => false,
      isReasoningAvailable: async () => true,
      finalizeChineseScript: async (text) => text,
    });
  const lastRequest = () => reasonRequests[reasonRequests.length - 1];

  await t.test("Cloud batch cleanup sends the captured app's tone", async () => {
    capturedCategory = "personal";
    const manager = createManager();
    manager.beginToneStyleCapture();
    await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
    assert.equal(lastRequest().tone, "very_casual");
    assert.equal(lastRequest().appCategory, "personal");
  });

  await t.test("streaming Cloud cleanup sends the captured app's tone", async () => {
    capturedCategory = "email";
    window.electronAPI.cloudStreamingUsage = async () => ({ success: true });
    const manager = Object.assign(createManager(), {
      streamingFinalText: RAW,
      streamingCleanupFns: [],
      micRecovery: { stop() {} },
      finishStreamingFallbackSegment: async () => {},
      mergeRecordedSegments: async () => null,
      awaitStreamingTextSettled: async () => {},
      getStreamingProvider: () => ({
        awaitsFinalTranscript: true,
        stop: async () => ({ success: true }),
      }),
      getStreamingProviderName: () => "openwhispr",
      shouldUseStreaming: () => false,
      onTranscriptionComplete: () => {},
    });
    manager.beginToneStyleCapture();
    await manager._finalizeStreamingRecording(null);
    assert.equal(lastRequest().tone, "excited");
    assert.equal(lastRequest().appCategory, "email");
  });

  await t.test("an app the classifier can't place gets the other-apps tone", async () => {
    capturedCategory = null;
    const manager = createManager();
    manager.beginToneStyleCapture();
    await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
    assert.equal(lastRequest().tone, "formal");
    assert.equal(lastRequest().appCategory, "other");
  });

  await t.test("no tone without a capture, or once Tone & Style is off", async () => {
    capturedCategory = "email";
    await createManager().processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
    assert.equal("tone" in lastRequest(), false);

    const manager = createManager();
    manager.beginToneStyleCapture();
    useSettingsStore.setState({ toneStyleEnabled: false });
    await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
    useSettingsStore.setState({ toneStyleEnabled: true });
    assert.equal("tone" in lastRequest(), false);
  });

  await t.test("an app classified after 1.5 s of speech still gets its tone", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout"] });
    let classify;
    capturedCategory = new Promise((resolve) => (classify = resolve));
    const manager = createManager();
    manager.beginToneStyleCapture();
    st.mock.timers.tick(1600);
    classify("email");
    assert.deepEqual(await manager.consumeToneStyle(), { appCategory: "email", tone: "excited" });
  });

  await t.test(
    "a cancelled upload that still resolves leaves the next dictation's tone alone",
    async (st) => {
      const started = deferred();
      const uploaded = deferred();
      let cancelled = false;
      st.mock.method(window.electronAPI, "cloudTranscribe", () => {
        started.resolve();
        return uploaded.promise;
      });
      const manager = createManager();
      const previousRequests = reasonRequests.length;
      const pending = manager.processWithOpenWhisprCloud(
        new Blob(["synthetic audio"]),
        {},
        () => cancelled
      );
      await started.promise;
      cancelled = true;
      capturedCategory = "work";
      manager.beginToneStyleCapture();
      uploaded.resolve({ success: true, text: RAW });
      await assert.rejects(pending, { name: "AbortError" });
      assert.equal(reasonRequests.length, previousRequests);
      assert.deepEqual(await manager.consumeToneStyle(), { appCategory: "work", tone: "casual" });
    }
  );

  await t.test("a new recording drops the previous recording's capture", async () => {
    capturedCategory = "work";
    const manager = createManager();
    manager.beginToneStyleCapture();
    manager.setVoiceAgentRequested(false);
    assert.equal(await manager.consumeToneStyle(), null);
  });

  await t.test("local and BYOK cleanup get the tone through the reasoning config", async () => {
    capturedCategory = "email";
    const configs = [];
    const manager = createManager();
    manager.processWithReasoningModel = async (_text, _model, _agentName, config) => {
      configs.push(config);
      return "Thanks so much for today!";
    };
    manager.beginToneStyleCapture();
    await manager.processTranscription(RAW, "local");
    assert.deepEqual(configs[0].toneStyle, { appCategory: "email", tone: "excited" });
    assert.equal(configs[0].inferenceScope, "dictationCleanup");
  });

  await t.test(
    "raw app rule skips Cloud cleanup and banks copy-only delivery overrides",
    async () => {
      const prevCount = reasonRequests.length;
      useSettingsStore.setState({
        toneStyleEnabled: false,
        appDictationRules: [
          {
            id: "r-term",
            enabled: true,
            name: "Terminal",
            match: { kind: "app", appId: "com.apple.Terminal", appName: "Terminal" },
            style: { mode: "raw" },
            overrides: { autoPaste: false },
          },
        ],
      });
      window.electronAPI.resolveDictationTarget = async () => ({
        appCategory: "other",
        matchedRuleId: "r-term",
      });
      try {
        const manager = createManager();
        manager.beginToneStyleCapture();
        const res = await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
        assert.equal(res.text, RAW);
        assert.equal(reasonRequests.length, prevCount, "raw rule must skip Cloud cleanup");
        assert.equal(
          transcribeOpts.at(-1)?.sendLogs,
          undefined,
          "raw rule must not suppress STT logging on /api/transcribe"
        );
        assert.deepEqual(manager._takePendingResultExtras().deliveryOverrides, {
          autoPaste: false,
        });
      } finally {
        delete window.electronAPI.resolveDictationTarget;
        useSettingsStore.setState({ toneStyleEnabled: true, appDictationRules: [] });
      }
    }
  );

  await t.test(
    "custom style app rule applies even when category tones are off and global custom prompt is set",
    async () => {
      useSettingsStore.setState({
        toneStyleEnabled: false,
        customPrompts: { cleanup: "Global custom prompt" },
        appDictationRules: [
          {
            id: "r-gh",
            enabled: true,
            name: "github.com",
            match: { kind: "site", urlHost: "github.com" },
            style: { mode: "custom", instruction: "Use markdown bullets." },
          },
        ],
      });
      window.electronAPI.resolveDictationTarget = async () => ({
        appCategory: "other",
        matchedRuleId: "r-gh",
      });
      try {
        const manager = createManager();
        manager.beginToneStyleCapture();
        await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
        assert.equal("tone" in lastRequest(), false);
        assert.ok(lastRequest().customPrompt.includes("Use markdown bullets."));
        assert.doesNotMatch(lastRequest().customPrompt, /Global custom prompt/);
      } finally {
        delete window.electronAPI.resolveDictationTarget;
        useSettingsStore.setState({
          toneStyleEnabled: true,
          customPrompts: { cleanup: "" },
          appDictationRules: [],
        });
      }
    }
  );

  await t.test(
    "late-resolving target from a previous recording cannot clobber a newer recording",
    async () => {
      useSettingsStore.setState({
        toneStyleEnabled: true,
        appDictationRules: [
          {
            id: "r-first",
            enabled: true,
            name: "WhatsApp",
            match: { kind: "app", appName: "WhatsApp" },
            style: { mode: "preset", tone: "very_casual" },
            overrides: { language: "es" },
          },
          {
            id: "r-second",
            enabled: true,
            name: "Cursor",
            match: { kind: "app", appName: "Cursor" },
            style: { mode: "preset", tone: "formal" },
            overrides: { language: "en" },
          },
        ],
      });
      const first = deferred();
      const second = deferred();
      let call = 0;
      window.electronAPI.resolveDictationTarget = () =>
        ++call === 1 ? first.promise : second.promise;
      try {
        const manager = Object.assign(createManager(), {
          getEffectiveSttLanguage: AudioManager.prototype.getEffectiveSttLanguage,
        });
        manager.beginToneStyleCapture();
        const staleResolve = manager.resolveActiveDictationTarget();
        // Start recording #2 before recording #1's IPC resolves.
        manager.beginToneStyleCapture();
        first.resolve({ appCategory: "personal", matchedRuleId: "r-first" });
        assert.equal(await staleResolve, null);

        // Concurrent resolves for the active recording both receive the resolved target.
        const concurrentA = manager.resolveActiveDictationTarget();
        const concurrentB = manager.resolveActiveDictationTarget();
        second.resolve({ appCategory: "other", matchedRuleId: "r-second" });
        const [resolvedA, resolvedB] = await Promise.all([concurrentA, concurrentB]);
        assert.equal(resolvedA.matchedRule.id, "r-second");
        assert.equal(resolvedB.matchedRule.id, "r-second");
        assert.equal(manager.getEffectiveSttLanguage(useSettingsStore.getState()), "en");

        manager._clearDictationTargetState();
        assert.equal(manager.activeRuleLanguageOverride, null);
      } finally {
        delete window.electronAPI.resolveDictationTarget;
        useSettingsStore.setState({ appDictationRules: [] });
      }
    }
  );
});
