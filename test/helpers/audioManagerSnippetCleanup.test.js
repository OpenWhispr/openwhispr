const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("dictation cleanup skips standalone snippet triggers and guards embedded snippets", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-snippet-cleanup-",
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

  const snippets = [
    { trigger: "my sig", replacement: "Best,\nChad" },
    { trigger: "Review this PR", replacement: "Critically review this PR." },
    { trigger: "OpenWhispr review", replacement: "Run OpenWhispr review." },
  ];

  const createManager = (overrides = {}) =>
    Object.assign(
      Object.create(AudioManager.prototype),
      {
        voiceAgentRequested: false,
        translationRequested: false,
        pendingCleanupFailure: null,
        getEffectiveSttLanguage: () => "en",
        getWhisperPrompt: () => null,
        isDictionaryEcho: () => false,
        isReasoningAvailable: async () => true,
        resolveActiveAppRule: async () => null,
        consumeToneStyle: async () => null,
        finalizeChineseScript: async (text) => text,
      },
      overrides
    );

  await t.test("local cleanup skips standalone triggers and guards embedded snippets", async () => {
    useSettingsStore.setState({
      useCleanupModel: true,
      cleanupMode: "local",
      cleanupProvider: "local",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
      customPrompts: { cleanup: "" },
      preferredLanguage: "en",
      customDictionary: ["OpenWhispr"],
      snippets,
      sharedDictionaryHints: { space: [], workspace: [] },
    });

    const localCalls = [];
    let nextReply = "";
    window.electronAPI.processLocalReasoning = async (userContent, _model, _agent, config) => {
      localCalls.push({ userContent, systemPrompt: config.systemPrompt });
      return { success: true, text: nextReply };
    };

    let toneCalls = 0;
    const manager = createManager({
      consumeToneStyle: async () => {
        toneCalls += 1;
        return null;
      },
    });

    // 1. Standalone trigger bypasses cleanup LLM and consumeToneStyle completely.
    const standalone = await manager.processTranscription("my sig.", "local-parakeet");
    assert.equal(standalone, "my sig.");
    assert.equal(localCalls.length, 0);
    assert.equal(toneCalls, 0);

    // 2. Unrelated dictation sends NO snippet triggers in the system prompt.
    nextReply = "Search open or installed websites.";
    const plain = await manager.processTranscription(
      "search open or installed websites",
      "local-parakeet"
    );
    assert.equal(plain, "Search open or installed websites.");
    assert.equal(localCalls.length, 1);
    assert.ok(localCalls[0].systemPrompt.includes("OpenWhispr"));
    assert.ok(!localCalls[0].systemPrompt.includes("Review this PR"));
    assert.ok(!localCalls[0].systemPrompt.includes("my sig"));

    // 3. Embedded spoken trigger is passed on-demand as a spelling hint (never unspoken triggers),
    //    and if cleanup still rewrites it, fallback keeps the raw transcript.
    nextReply = "Please add my signature before sending.";
    const dropped = await manager.processTranscription(
      "um please add my sig before sending",
      "local-parakeet"
    );
    assert.equal(dropped, "um please add my sig before sending");
    assert.equal(localCalls.length, 2);
    assert.ok(localCalls[1].systemPrompt.includes("my sig"));
    assert.ok(!localCalls[1].systemPrompt.includes("Review this PR"));

    // 4. Embedded trigger preserved by cleanup keeps the cleaned text.
    nextReply = "Please add my sig before sending.";
    const preserved = await manager.processTranscription(
      "um please add my sig before sending",
      "local-parakeet"
    );
    assert.equal(preserved, "Please add my sig before sending.");

    // 5. Legitimate STT spelling repair into a trigger is allowed.
    nextReply = "Please run OpenWhispr review.";
    const repaired = await manager.processTranscription(
      "um please run open whisper review",
      "local-parakeet"
    );
    assert.equal(repaired, "Please run OpenWhispr review.");

    // 6. Hallucinated ungrounded trigger falls back to raw transcript.
    nextReply = "It says you can search Review this PR or type in a URL.";
    const hallucinated = await manager.processTranscription(
      "it says you can search open or installed websites or type in a URL",
      "local-parakeet"
    );
    assert.equal(
      hallucinated,
      "it says you can search open or installed websites or type in a URL"
    );

    // 7. Custom cleanup prompt output is NOT silently discarded when it rewrites a trigger.
    useSettingsStore.setState({ customPrompts: { cleanup: "Summarize in 3 words." } });
    nextReply = "Add signature now.";
    const customRewritten = await manager.processTranscription(
      "um please add my sig before sending",
      "local-parakeet"
    );
    assert.equal(customRewritten, "Add signature now.");
  });

  await t.test(
    "cloud batch cleanup skips standalone triggers without tone wait and surfaces leak notice",
    async () => {
      useSettingsStore.setState({
        isSignedIn: true,
        useCleanupModel: true,
        cleanupMode: "openwhispr",
        cleanupCloudMode: "openwhispr",
        customPrompts: { cleanup: "" },
        preferredLanguage: "en",
        customDictionary: ["OpenWhispr", "Parakeet"],
        snippets,
        sharedDictionaryHints: { space: [], workspace: [] },
      });

      let rawTranscript = "Review this PR.";
      let cloudReply = "Should not run.";
      let cloudCalls = 0;
      let toneCalls = 0;
      window.electronAPI.cloudTranscribe = async () => ({ success: true, text: rawTranscript });
      window.electronAPI.cloudReason = async () => {
        cloudCalls += 1;
        return { success: true, text: cloudReply };
      };

      const manager = createManager({
        consumeToneStyle: async () => {
          toneCalls += 1;
          return null;
        },
      });

      // Standalone trigger bypasses /api/reason and consumeToneStyle.
      const standalone = await manager.processWithOpenWhisprCloud(new Blob(["audio"]));
      assert.equal(standalone.text, "Review this PR.");
      assert.equal(cloudCalls, 0);
      assert.equal(toneCalls, 0);

      // Leaked dictionary run is rejected, keeps raw transcript, and sets localized cleanupFailure.
      rawTranscript = "it says you can search open or installed websites or type in a URL";
      cloudReply = "It says you can search OpenWhispr, Parakeet, or type in a URL.";
      const leaked = await manager.processWithOpenWhisprCloud(new Blob(["audio"]));
      assert.equal(leaked.text, rawTranscript);
      assert.equal(cloudCalls, 1);
      assert.equal(
        manager._takePendingResultExtras().cleanupFailure?.messageKey,
        "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak"
      );

      // Hallucinated ungrounded snippet trigger falls back to raw transcript.
      cloudReply = "It says you can search Review this PR or type in a URL.";
      const hallucinated = await manager.processWithOpenWhisprCloud(new Blob(["audio"]));
      assert.equal(hallucinated.text, rawTranscript);
      assert.equal(cloudCalls, 2);
    }
  );

  await t.test(
    "streaming combined cleanup validates against start-of-stream dictionary snapshot",
    async () => {
      useSettingsStore.setState({
        isSignedIn: true,
        useCleanupModel: true,
        cleanupMode: "openwhispr",
        cleanupCloudMode: "openwhispr",
        customPrompts: { cleanup: "" },
        preferredLanguage: "en",
        customDictionary: ["UnrelatedOnly"],
        snippets,
        sharedDictionaryHints: { space: [], workspace: [] },
      });

      const raw = "it says you can search open or installed websites or type in a URL";
      let completedResult = null;
      let cloudReasonCalls = 0;
      window.electronAPI.cloudReason = async () => {
        cloudReasonCalls += 1;
        return { success: true, text: "unexpected fallback" };
      };
      const manager = createManager({
        _streamingMeteredByCloud: true,
        streamingFinalText: raw,
        streamingCleanupFns: [],
        micRecovery: { stop() {} },
        finishStreamingFallbackSegment: async () => {},
        mergeRecordedSegments: async () => null,
        awaitStreamingTextSettled: async () => {},
        getStreamingProviderName: () => "hosted-stt",
        shouldUseStreaming: () => false,
        onTranscriptionComplete: (res) => {
          completedResult = res;
        },
      });
      const snapshotOptions = {
        agentName: "OpenWhispr",
        customDictionary: ["OpenWhispr", "Parakeet"],
        customPrompt: undefined,
        ...manager.getEffectiveCleanupLanguageContext(useSettingsStore.getState(), "en"),
        locale: "en",
      };
      manager._activePipelineOptions = snapshotOptions;
      manager.getStreamingProvider = () => ({
        finalizeAcknowledged: true,
        finalize: async () => ({
          success: true,
          text: raw,
          cleanupStatus: "complete",
          cleanupOptions: snapshotOptions,
          cleanupText: "It says you can search OpenWhispr, Parakeet, or type in a URL.",
        }),
        stop: async () => ({ success: true }),
      });
      window.electronAPI.cloudStreamingUsage = async () => ({ success: true });

      await manager._finalizeStreamingRecording(null);
      await new Promise(setImmediate);

      // Even though stop-time settings changed to ["UnrelatedOnly"], the start-of-stream
      // snapshot dictionary ["OpenWhispr", "Parakeet"] catches the combinedCleanup leak
      // without falling back to /api/reason.
      assert.equal(cloudReasonCalls, 0);
      assert.equal(completedResult?.text, raw);
      assert.equal(
        completedResult?.cleanupFailure?.messageKey,
        "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak"
      );
    }
  );

  await t.test(
    "runTranslationChain guards retained cleanup when shouldTranslate is false",
    async () => {
      useSettingsStore.setState({
        isSignedIn: true,
        useCleanupModel: true,
        cleanupMode: "openwhispr",
        cleanupCloudMode: "openwhispr",
        customPrompts: { cleanup: "" },
        preferredLanguage: "en",
        translationSourceLanguage: "en",
        translationTargetLanguage: "en",
        customDictionary: ["OpenWhispr"],
        snippets,
        sharedDictionaryHints: { space: [], workspace: [] },
      });

      window.electronAPI.cloudReason = async () => ({
        success: true,
        text: "It says you can search Review this PR or type in a URL.",
      });

      const manager = createManager();
      const raw = "it says you can search open or installed websites or type in a URL";
      const result = await manager.runTranslationChain({
        text: raw,
        settings: useSettingsStore.getState(),
        agentName: "OpenWhispr",
        route: {
          cleanupReachable: true,
          cleanupConfig: { language: "en" },
          model: "translate-model",
          config: { systemPrompt: "Translate" },
        },
        cleanup: { mode: "cloudReason" },
      });
      assert.equal(result.text, raw);
    }
  );

  await t.test(
    "streaming combinedCleanup falls back to /api/reason with trigger hint when it drops a spoken trigger",
    async () => {
      useSettingsStore.setState({
        isSignedIn: true,
        useCleanupModel: true,
        cleanupMode: "openwhispr",
        cleanupCloudMode: "openwhispr",
        customPrompts: { cleanup: "" },
        preferredLanguage: "en",
        customDictionary: ["OpenWhispr"],
        snippets: [...snippets, { trigger: "Kube", replacement: "kubectl get pods" }],
        sharedDictionaryHints: { space: ["Kube"], workspace: [] },
      });

      const raw = "um please run kube and add my sig before lunch";
      let completedResult = null;
      const reasonRequests = [];
      window.electronAPI.cloudReason = async (_text, config) => {
        reasonRequests.push(config);
        return { success: true, text: "Please run Kube and add my sig before lunch." };
      };
      const manager = createManager({
        _streamingMeteredByCloud: true,
        streamingFinalText: raw,
        streamingCleanupFns: [],
        micRecovery: { stop() {} },
        finishStreamingFallbackSegment: async () => {},
        mergeRecordedSegments: async () => null,
        awaitStreamingTextSettled: async () => {},
        getStreamingProviderName: () => "hosted-stt",
        shouldUseStreaming: () => false,
        onTranscriptionComplete: (res) => {
          completedResult = res;
        },
      });
      const snapshotOptions = {
        agentName: "OpenWhispr",
        customDictionary: ["OpenWhispr"],
        sharedDictionary: ["Kube"],
        customPrompt: undefined,
        ...manager.getEffectiveCleanupLanguageContext(useSettingsStore.getState(), "en"),
        locale: "en",
      };
      manager._activePipelineOptions = snapshotOptions;
      manager.getStreamingProvider = () => ({
        finalizeAcknowledged: true,
        finalize: async () => ({
          success: true,
          text: raw,
          cleanupStatus: "complete",
          cleanupOptions: snapshotOptions,
          // Combined cleanup rewrote "my sig" -> "my signature" because triggers weren't in start snapshot.
          cleanupText: "Please run Kube and add my signature before lunch.",
        }),
        stop: async () => ({ success: true }),
      });
      window.electronAPI.cloudStreamingUsage = async () => ({ success: true });

      await manager._finalizeStreamingRecording(null);
      await new Promise(setImmediate);

      assert.equal(reasonRequests.length, 1);
      // "my sig" added on-demand; "Kube" NOT duplicated into customDictionary since it's already in sharedDictionary.
      assert.deepEqual(reasonRequests[0].customDictionary, ["OpenWhispr", "my sig"]);
      assert.deepEqual(reasonRequests[0].sharedDictionary, ["Kube"]);
      assert.equal(completedResult?.text, "Please run Kube and add my sig before lunch.");
    }
  );
});
