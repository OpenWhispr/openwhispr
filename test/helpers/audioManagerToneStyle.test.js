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
  let matchedRuleId = null;
  window.electronAPI.resolveDictationTarget = async () => ({
    appCategory: await capturedCategory,
    matchedRuleId,
  });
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
  // A batch dictation as processAudio runs it: the app's rule settles first.
  const transcribe = async (manager) => {
    await manager._settleSttLanguage();
    return manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
  };

  await t.test("Cloud batch cleanup sends the captured app's tone", async () => {
    capturedCategory = "personal";
    const manager = createManager();
    manager.beginToneStyleCapture();
    await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
    assert.equal(lastRequest().tone, "very_casual");
    assert.equal(lastRequest().appCategory, "personal");
  });

  window.electronAPI.cloudStreamingUsage = async () => ({ success: true });
  const finalizeStreamed = async (manager, streamingFinalText = RAW) => {
    const published = [];
    Object.assign(manager, {
      streamingFinalText,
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
      onTranscriptionComplete: (result) => published.push(result),
    });
    await manager._finalizeStreamingRecording(null);
    return published[0]?.text;
  };

  await t.test("streaming Cloud cleanup sends the captured app's tone", async () => {
    capturedCategory = "email";
    const manager = createManager();
    manager.beginToneStyleCapture();
    await finalizeStreamed(manager);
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
      capturedCategory = "other";
      matchedRuleId = "r-term";
      try {
        const manager = createManager();
        manager.beginToneStyleCapture();
        const res = await transcribe(manager);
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
        matchedRuleId = null;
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
      capturedCategory = "other";
      matchedRuleId = "r-gh";
      try {
        const manager = createManager();
        manager.beginToneStyleCapture();
        await manager.processWithOpenWhisprCloud(new Blob(["synthetic audio"]));
        assert.equal("tone" in lastRequest(), false);
        assert.ok(lastRequest().customPrompt.includes("Use markdown bullets."));
        assert.doesNotMatch(lastRequest().customPrompt, /Global custom prompt/);
        manager.beginToneStyleCapture();
        assert.equal(await manager.consumeToneStyle("Um, so..."), null, "nothing to restyle");
      } finally {
        matchedRuleId = null;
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
      const { resolveDictationTarget } = window.electronAPI;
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
        window.electronAPI.resolveDictationTarget = resolveDictationTarget;
        useSettingsStore.setState({ appDictationRules: [] });
      }
    }
  );

  const languageRule = {
    id: "r-ja",
    enabled: true,
    name: "LINE",
    match: { kind: "app", appName: "LINE" },
    style: { mode: "inherit" },
    overrides: { language: "ja" },
  };
  const withRule = async (rule, run) => {
    useSettingsStore.setState({ appDictationRules: [rule] });
    capturedCategory = "personal";
    matchedRuleId = rule.id;
    try {
      await run(
        Object.assign(createManager(), {
          getEffectiveSttLanguage: AudioManager.prototype.getEffectiveSttLanguage,
        })
      );
    } finally {
      matchedRuleId = null;
      useSettingsStore.setState({ appDictationRules: [], toneStyleEnabled: true });
    }
  };

  await t.test("a rule's language reaches both transcription and cleanup", () =>
    withRule(languageRule, async (manager) => {
      manager.beginToneStyleCapture();
      await transcribe(manager);
      assert.equal(transcribeOpts.at(-1).language, "ja");
      assert.equal(lastRequest().language, "ja");
    })
  );

  await t.test("a rule found after the audio was sent leaves the cleanup language alone", (st) =>
    withRule(languageRule, async (manager) => {
      const app = deferred();
      capturedCategory = app.promise;
      st.mock.method(window.electronAPI, "cloudTranscribe", async (_audio, opts) => {
        transcribeOpts.push(opts);
        app.resolve("personal");
        return { success: true, text: RAW };
      });
      manager.beginToneStyleCapture();
      await transcribe(manager);
      assert.equal(transcribeOpts.at(-1).language, "en");
      assert.equal(lastRequest().language, "en");
      assert.equal(lastRequest().tone, "very_casual", "its other settings still apply");
    })
  );

  await t.test("a rule keeps the English spelling setting, with Cloud told about it", async () => {
    useSettingsStore.setState({ preferredLanguage: "auto", englishVariantPreference: "en-GB" });
    const styled = { ...languageRule, overrides: {} };
    const custom = { ...styled, style: { mode: "custom", instruction: "Use bullets." } };
    try {
      for (const run of [transcribe, finalizeStreamed]) {
        await withRule(styled, async (manager) => {
          manager.beginToneStyleCapture();
          await run(manager);
          assert.equal(lastRequest().cleanupEnglishVariant, "en-GB");
          assert.equal(lastRequest().customPrompt, undefined);
        });
        // Cloud adds British dates and pounds only when it gets no custom prompt.
        await withRule(custom, async (manager) => {
          manager.beginToneStyleCapture();
          await run(manager);
          assert.equal(lastRequest().cleanupEnglishVariant, "en-GB");
          assert.match(lastRequest().customPrompt, /write dates as 15 January 2026[^]*Use bullets/);
        });
      }
    } finally {
      useSettingsStore.setState({
        preferredLanguage: "en",
        englishVariantPreference: "as-transcribed",
      });
    }
  });

  await t.test(
    "a rule's own language decides the spelling, and its translation is kept",
    async () => {
      const raw = { mode: "raw" };
      const british = { ...languageRule, style: raw, overrides: { language: "en-GB" } };
      const spanish = { ...languageRule, style: raw, overrides: { translationTarget: "es" } };
      const speak = (text) => {
        window.electronAPI.cloudTranscribe = async () => ({ success: true, text });
      };
      const { cloudTranscribe } = window.electronAPI;
      try {
        for (const run of [transcribe, finalizeStreamed]) {
          await withRule(british, async (manager) => {
            speak("My favorite color.");
            manager.beginToneStyleCapture();
            const result = await run(manager, "My favorite color.");
            assert.equal(result.text ?? result, "My favourite colour.");
          });
          // The rule's Spanish wins over the Translation hotkey's own target.
          useSettingsStore.setState({
            preferredLanguage: "en-GB",
            translationTargetLanguage: "en-GB",
          });
          await withRule(spanish, async (manager) => {
            speak("Red color");
            manager.runTranslationChain = async () => {
              manager.translationApplied = true;
              return { text: "Color rojo", translated: true };
            };
            manager.beginToneStyleCapture();
            const result = await run(manager, "Red color");
            assert.equal(result.text ?? result, "Color rojo");
          });
          useSettingsStore.setState({ preferredLanguage: "en" });
        }
      } finally {
        window.electronAPI.cloudTranscribe = cloudTranscribe;
        useSettingsStore.setState({ preferredLanguage: "en" });
      }
    }
  );

  await t.test("one dictation waits for its app once, then reads it as another app", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    st.mock.method(performance, "now", () => now);
    capturedCategory = new Promise(() => {});
    const manager = createManager();
    manager.setVoiceAgentRequested(false);
    manager.beginToneStyleCapture();
    const waiting = manager.consumeToneStyle();
    now = 1500;
    st.mock.timers.tick(1500);
    assert.deepEqual(await waiting, { appCategory: "other", tone: "formal" });

    const again = manager.consumeToneStyle();
    st.mock.timers.tick(1);
    assert.deepEqual(await again, { appCategory: "other", tone: "formal" });
  });

  await t.test("a cancelled dictation that settles late keeps the next one's app", async () => {
    capturedCategory = "work";
    const manager = createManager();
    manager.isProcessing = true;
    manager.beginToneStyleCapture();
    manager.cancelProcessing();
    manager.setVoiceAgentRequested(false);
    manager.beginToneStyleCapture();
    manager._settleProcessingPipeline();
    assert.deepEqual(await manager.consumeToneStyle(), { appCategory: "work", tone: "casual" });
  });

  await t.test("History keeps the rule, and whether the rule had it translated", async () => {
    const french = { ...languageRule, id: "r-fr", overrides: { translationTarget: "fr" } };
    await withRule(french, async (manager) => {
      manager.beginToneStyleCapture();
      await manager.resolveActiveDictationTarget();
      assert.deepEqual(manager._takePendingResultExtras().historyRoute, {
        routeKind: "translation",
        appRuleId: "r-fr",
      });
    });
    const off = { ...languageRule, id: "r-off", overrides: { translationTarget: "off" } };
    await withRule(off, async (manager) => {
      manager.translationRequested = true;
      manager.beginToneStyleCapture();
      await manager.resolveActiveDictationTarget();
      assert.deepEqual(manager._takePendingResultExtras().historyRoute, {
        routeKind: null,
        appRuleId: "r-off",
      });
    });
  });

  await t.test("the start waits for the app only when its language changes the route", () =>
    withRule(languageRule, async (manager) => {
      manager.beginToneStyleCapture();
      manager.shouldUseStreaming = (_signedIn, language = "en") => language === "en";
      assert.equal(manager.appRuleMayChangeStart(), true);
      manager.shouldUseStreaming = () => true;
      assert.equal(manager.appRuleMayChangeStart(), false);

      // A Cohere preview in another language would reload the model for the final text.
      useSettingsStore.setState({
        useLocalWhisper: true,
        localTranscriptionProvider: "cohere",
        showTranscriptionPreview: true,
      });
      try {
        assert.equal(manager.appRuleMayChangeStart(), true);
        useSettingsStore.setState({ showTranscriptionPreview: false });
        assert.equal(manager.appRuleMayChangeStart(), false);
      } finally {
        useSettingsStore.setState({
          useLocalWhisper: false,
          localTranscriptionProvider: "whisper",
        });
      }
    })
  );

  await t.test("a cancelled dictation is saved with its own rule, not the next one's", async () => {
    const next = { ...languageRule, id: "r-next" };
    const saved = deferred();
    window.electronAPI.saveTranscription = async (_text, _raw, options) => {
      saved.resolve(options);
      return null;
    };
    useSettingsStore.setState({ saveDiscardedTranscriptions: true });
    try {
      await withRule(languageRule, async (manager) => {
        useSettingsStore.setState({ appDictationRules: [languageRule, next] });
        // The usual case: nothing has read the app lookup when the user cancels.
        const lookup = deferred();
        capturedCategory = lookup.promise;
        Object.assign(manager, {
          translationRequested: true,
          isRecording: true,
          audioChunks: [new Blob(["speech"])],
          _batchSegments: [],
          recordingMimeType: "audio/webm",
          recordingStartTime: Date.now() - 5000,
          micRecovery: { stop() {} },
          mergeRecordedSegments: async ([blob]) => blob,
        });
        manager.beginToneStyleCapture();
        manager.discardBatchRecording();

        lookup.resolve("other");
        await Promise.resolve();
        matchedRuleId = next.id;
        capturedCategory = "other";
        manager.setVoiceAgentRequested(false);
        manager.setTranslationRequested(false);
        manager.beginToneStyleCapture();
        await manager.resolveActiveDictationTarget();
        assert.equal(manager._historyRoute().appRuleId, next.id);

        const { status, routeKind, appRuleId } = await saved.promise;
        assert.deepEqual(
          { status, routeKind, appRuleId },
          { status: "discarded", routeKind: "translation", appRuleId: languageRule.id }
        );
      });
    } finally {
      delete window.electronAPI.saveTranscription;
      useSettingsStore.setState({ saveDiscardedTranscriptions: false });
    }
  });

  await t.test("a dictation no rule matched says so in its result", () =>
    withRule(languageRule, async (manager) => {
      matchedRuleId = null;
      manager.beginToneStyleCapture();
      await manager.resolveActiveDictationTarget();
      assert.deepEqual(manager._takePendingResultExtras().historyRoute, { routeKind: null });
    })
  );
});
