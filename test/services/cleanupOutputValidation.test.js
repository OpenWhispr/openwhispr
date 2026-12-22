const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const DUPLICATE = `**Cleaned transcript:**\n${CLEAN}\n\n${CLEAN}`;

test("cleanup validates completed provider output using the request's prompt settings", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-cleanup-output-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  const setCustomPrompt = (cleanup) => useSettingsStore.setState({ customPrompts: { cleanup } });
  setCustomPrompt("");
  window.electronAPI.processLocalReasoning = async () => ({ success: true, text: DUPLICATE });
  const process = (config = {}) =>
    service.processText(RAW, "test-model", null, {
      provider: "local",
      ...config,
    });

  await t.test("a complete but duplicated local answer fails cleanup", async () => {
    await assert.rejects(process(), { code: "CLEANUP_OUTPUT_INVALID" });
  });

  await t.test("custom and explicit non-cleanup prompts remain unmodified", async () => {
    for (const config of [
      { systemPrompt: "Repeat the text twice" },
      { inferenceScope: "noteFormatting" },
      { requiresAgent: true },
    ]) {
      assert.equal(await process(config), DUPLICATE);
    }
    // Saved custom cleanup prompts retain custom-output semantics.
    setCustomPrompt("Repeat the text twice");
    assert.equal(await process({ inferenceScope: "dictationCleanup" }), DUPLICATE);
    setCustomPrompt("");
    await assert.rejects(process({ inferenceScope: "dictationCleanup" }), {
      code: "CLEANUP_OUTPUT_INVALID",
    });
  });

  await t.test(
    "settings changes during inference do not change validation eligibility",
    async () => {
      for (const customAtStart of ["", "Repeat the text twice"]) {
        setCustomPrompt(customAtStart);
        window.electronAPI.processLocalReasoning = async () => {
          setCustomPrompt(customAtStart ? "" : "Repeat the text twice");
          return { success: true, text: DUPLICATE };
        };
        if (customAtStart) assert.equal(await process(), DUPLICATE);
        else await assert.rejects(process(), { code: "CLEANUP_OUTPUT_INVALID" });
      }
    }
  );

  await t.test(
    "Cloud, Anthropic, enterprise, Gemini and Custom providers share validation",
    async () => {
      setCustomPrompt("");
      window.electronAPI.cloudReason = async () => ({ success: true, text: DUPLICATE });
      window.electronAPI.processAnthropicReasoning = async () => ({
        success: true,
        text: DUPLICATE,
      });
      window.electronAPI.processEnterpriseReasoning = async () => ({
        success: true,
        text: DUPLICATE,
      });
      window.electronAPI.getGeminiKey = async () => "synthetic-key";
      const originalFetch = globalThis.fetch;
      t.after(() => {
        globalThis.fetch = originalFetch;
      });
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: DUPLICATE }, finish_reason: "stop" }],
            candidates: [{ content: { parts: [{ text: DUPLICATE }] }, finishReason: "STOP" }],
          }),
          { headers: { "Content-Type": "application/json" } }
        );
      for (const config of [
        { provider: "openwhispr" },
        { provider: "anthropic" },
        { provider: "bedrock" },
        { provider: "gemini" },
        {
          provider: "custom",
          baseUrl: "https://cleanup.example.test/v1/chat/completions",
          customApiKey: "synthetic-key",
        },
      ]) {
        await assert.rejects(process(config), { code: "CLEANUP_OUTPUT_INVALID" }, config.provider);
      }
    }
  );

  await t.test("history retry keeps the raw row on rejected cleanup, flags partials", async () => {
    setCustomPrompt("");
    useSettingsStore.setState({
      cleanupMode: "local",
      cleanupProvider: "local",
      cleanupModel: "test-model",
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: DUPLICATE });
    const row = { id: 123, text: RAW, raw_text: RAW };
    useSettingsStore.setState({
      translationSourceLanguage: "es",
      preferredLanguage: "en",
      customDictionary: ["Amaya", "a".repeat(60)],
      sharedDictionaryHints: { space: ["Puebla"], workspace: ["Amaya"] },
    });
    let retrySettings;
    window.electronAPI.retryTranscription = async (_id, settings) => {
      retrySettings = settings;
      return { success: true, transcription: row };
    };
    window.electronAPI.updateTranscriptionText = async () =>
      assert.fail("rejected cleanup must not overwrite the row");
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../src/components/ControlPanel.tsx"),
      "utf8"
    );
    const parsed = ts.createSourceFile(
      "ControlPanel.tsx",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    let callback;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === "retryTranscription") {
        callback = node.initializer.arguments[0].getText(parsed);
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    assert.ok(callback, "the history retry callback must be present");
    // Execute the real callback without mounting the whole application shell.
    const code = ts.transpileModule(`const retry = ${callback};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const settingsModule = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const { getEffectiveDictionaryWords, getKeytermDictionaryWords, limitBatchKeyterms } =
      await vite.ssrLoadModule("/utils/snippets.ts");
    // Supply the real imports the callback closes over in the renderer.
    const { providerCleanupStandsIn } = await vite.ssrLoadModule("/helpers/dictationRouting.js");
    const { allowsPersonalDictationCleanup, canUseAssemblyAiRewrite, canUseGeminiSmartCleanup } =
      await vite.ssrLoadModule("/services/managedTranscription.ts");
    const { resolveEffectiveGeminiMode } = await vite.ssrLoadModule("/utils/gemini.js");
    const { providerErrorToastProps } = await vite.ssrLoadModule("/utils/describeProviderError.ts");
    const audioManagerModule = await vite.ssrLoadModule("/helpers/audioManager.js");
    const enterpriseIdentityModule = await vite.ssrLoadModule("/stores/enterpriseIdentityStore.ts");
    const { executeTranslationChain, shouldRunTranslateStep } = await vite.ssrLoadModule(
      "/helpers/translationChain.js"
    );
    const toasts = [];
    let displayedRow;
    const retry = vm.runInNewContext(`${code}\nretry`, {
      require: (id) => {
        if (id === "../services/ReasoningService") return { __esModule: true, default: service };
        if (id === "../stores/settingsStore") return settingsModule;
        if (id === "../helpers/audioManager") return audioManagerModule;
        throw new Error(`Unexpected history retry import: ${id}`);
      },
      window,
      captureInferenceOwner: enterpriseIdentityModule.captureInferenceOwner,
      DICTATION_INFERENCE_SCOPES: enterpriseIdentityModule.DICTATION_INFERENCE_SCOPES,
      getManagedScopeResolution: enterpriseIdentityModule.getManagedScopeResolution,
      getEffectiveDictionaryWords,
      getDictionaryHintWords: (await vite.ssrLoadModule("/utils/snippets.ts"))
        .getDictionaryHintWords,
      getKeytermDictionaryWords,
      user: { id: "account-a" },
      ...(await vite.ssrLoadModule("/helpers/fourierPilotSelection.js")),
      ...(await vite.ssrLoadModule("/config/toneStyle.ts")),
      limitBatchKeyterms,
      sarvamTranscriptLanguage: (await vite.ssrLoadModule("/utils/sarvam.js"))
        .sarvamTranscriptLanguage,
      resolveEffectiveGeminiMode,
      getEffectiveCleanupModel: settingsModule.getEffectiveCleanupModel,
      isCloudCleanupMode: settingsModule.isCloudCleanupMode,
      getSettings: settingsModule.getSettings,
      getManagedTranscriptionResolution: () => null,
      isTranscriptionContextAllowed: () => true,
      usePolicyStore,
      useCleanupModel: true,
      getAgentName: () => "OpenWhispr",
      executeTranslationChain,
      shouldRunTranslateStep,
      logger: { warn() {} },
      hasTextContent: (text) => typeof text === "string" && text.trim().length > 0,
      ...(await vite.ssrLoadModule("/utils/chineseScript.js")),
      ...(await vite.ssrLoadModule("/utils/englishSpelling.js")),
      updateInStore: (value) => {
        displayedRow = value;
      },
      toast: (value) => toasts.push(value),
      t: (key) => key,
      providerErrorToastProps,
      providerCleanupStandsIn,
      allowsPersonalDictationCleanup,
      canUseAssemblyAiRewrite,
      canUseGeminiSmartCleanup,
      assertValidCleanupOutput: (await vite.ssrLoadModule("/utils/cleanupOutput.ts"))
        .assertValidCleanupOutput,
    });
    useSettingsStore.setState({ cloudTranscriptionProvider: "sarvam" });
    await retry(row.id);
    assert.deepEqual(Array.from(retrySettings.keyterms), ["Amaya", "a".repeat(60), "Puebla"]);
    useSettingsStore.setState({ cloudTranscriptionProvider: "assemblyai" });
    await retry(row.id);
    assert.equal(retrySettings.translationSourceLanguage, "es");
    assert.equal(retrySettings.preferredLanguage, "en");
    assert.deepEqual(Array.from(retrySettings.keyterms), ["Amaya", "a".repeat(50), "Puebla"]);
    assert.strictEqual(displayedRow, row);
    assert.ok(
      toasts.some(
        (toast) => toast.description === "hooks.audioRecording.errorDescriptions.cleanupDuplicated"
      ),
      JSON.stringify(toasts)
    );

    // A clean retry confirms without a description.
    toasts.length = 0;
    window.localStorage.setItem("openwhispr:fourier-english:account-a", "1");
    useSettingsStore.setState({
      cloudTranscriptionMode: "openwhispr",
      useLocalWhisper: false,
      customDictionary: [],
      sharedDictionaryHints: { space: [], workspace: [] },
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: RAW });
    await retry(row.id);
    assert.equal(retrySettings.fourierAccount, "account-a");
    // Toasts are built in the vm's realm; copy them so deepEqual compares values.
    const shown = () => toasts.map((toast) => ({ ...toast }));
    assert.deepEqual(shown(), [{ title: "controlPanel.history.retrySuccess" }]);

    // A provider rewrite is saved with its verbatim source when workspace policy allows it.
    useSettingsStore.setState({ useCleanupModel: true, toneStyleEnabled: false });
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: row,
      cleanedText: CLEAN,
    });
    window.electronAPI.updateTranscriptionText = async (id, text, rawText) => {
      assert.deepEqual([id, text, rawText], [row.id, CLEAN, RAW]);
      return { success: true, transcription: { ...row, text } };
    };
    await retry(row.id);
    assert.equal(displayedRow.text, CLEAN);

    // A bad provider rewrite must leave the retry's raw row intact.
    const validRetry = window.electronAPI.retryTranscription;
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: row,
      cleanedText: DUPLICATE,
    });
    toasts.length = 0;
    await retry(row.id);
    assert.strictEqual(displayedRow, row);
    assert.ok(
      toasts.some(
        (toast) => toast.description === "hooks.audioRecording.errorDescriptions.cleanupDuplicated"
      )
    );
    window.electronAPI.retryTranscription = validRetry;

    // If policy changes after transcription, discard the returned rewrite.
    const { managedPolicy } = require("../helpers/harness/policyFixtures");
    usePolicyStore.setState({
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["local", "providers"], allowedByokProviders: ["openai"] },
      }),
    });
    await retry(row.id);
    assert.strictEqual(displayedRow, row);
    usePolicyStore.setState({ status: "unmanaged", policy: null });

    // A partial result must say so, as dictation does, while still confirming the
    // retry or recovery the user asked for.
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: row,
      warning: "truncated",
    });
    for (const [options, title] of [
      [undefined, "controlPanel.history.retrySuccess"],
      [{ isRecover: true }, "controlPanel.history.discarded.recovered"],
    ]) {
      toasts.length = 0;
      await retry(row.id, options);
      assert.deepEqual(
        shown(),
        [{ title, description: "hooks.audioRecording.partialTranscription.description" }],
        JSON.stringify(options)
      );
    }

    // The app rule the dictation ran with applies to its retry too.
    const getTranscriptionById = window.electronAPI.getTranscriptionById;
    window.electronAPI.getTranscriptionById = async () => ({ ...row, app_rule_id: "r-notes" });
    window.electronAPI.retryTranscription = async (_id, settings) => {
      retrySettings = settings;
      return { success: true, transcription: row };
    };
    window.electronAPI.processLocalReasoning = async () =>
      assert.fail("a raw rule must not clean up");
    useSettingsStore.setState({
      appDictationRules: [
        {
          id: "r-notes",
          enabled: true,
          name: "Notes",
          match: { kind: "app", appName: "Notes" },
          style: { mode: "raw" },
          overrides: { language: "fr" },
        },
      ],
    });
    await retry(row.id);
    assert.equal(retrySettings.preferredLanguage, "fr");
    assert.strictEqual(displayedRow, row);

    // A rule that now turns translation off keeps the retry from translating, and
    // has the audio read in the dictation language again.
    const translated = { ...row, route_kind: "translation" };
    window.electronAPI.getTranscriptionById = async () => ({
      ...translated,
      app_rule_id: "r-notes",
    });
    window.electronAPI.retryTranscription = async (_id, settings) => {
      retrySettings = settings;
      return { success: true, transcription: translated };
    };
    useSettingsStore.setState({
      useDictationTranslation: true,
      translationTargetLanguage: "de",
      translationMode: "local",
      translationModel: "test-model",
      appDictationRules: [
        {
          id: "r-notes",
          enabled: true,
          name: "Notes",
          match: { kind: "app", appName: "Notes" },
          style: { mode: "raw" },
          overrides: { translationTarget: "off" },
        },
      ],
    });
    await retry(row.id);
    assert.equal(retrySettings.translationSourceLanguage, "en");
    assert.strictEqual(displayedRow, translated);
    useSettingsStore.setState({ appDictationRules: [], useDictationTranslation: false });
    window.electronAPI.getTranscriptionById = getTranscriptionById;

    const chineseRaw = "這是繁體中文軟體";
    const chineseClean = "这是为什么？";
    useSettingsStore.setState({ preferredLanguage: "auto", chineseScriptPreference: "simplified" });
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: { ...row, text: chineseRaw, raw_text: chineseRaw },
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: chineseClean });
    const writes = [];
    window.electronAPI.updateTranscriptionText = async (_id, text, rawText) => {
      writes.push([text, rawText]);
      return { success: true, transcription: { ...row, text, raw_text: rawText } };
    };
    await retry(row.id);
    assert.deepEqual(writes, [[chineseClean, chineseRaw]]);
    assert.equal(displayedRow.text, chineseClean);

    // A failed write leaves the raw row eligible for its normal script conversion.
    writes.length = 0;
    window.electronAPI.updateTranscriptionText = async (_id, text, rawText) => {
      writes.push([text, rawText]);
      return text === chineseClean
        ? { success: false }
        : { success: true, transcription: { ...row, text, raw_text: rawText } };
    };
    await retry(row.id);
    assert.deepEqual(writes, [
      [chineseClean, chineseRaw],
      ["这是繁体中文软件", chineseRaw],
    ]);
    assert.equal(displayedRow.text, "这是繁体中文软件");

    // A translation retry whose translation left the cleanup reply keeps its script.
    useSettingsStore.setState({
      useDictationTranslation: true,
      translationSourceLanguage: "auto",
      translationTargetLanguage: "en",
      translationMode: "local",
      translationModel: "test-model",
    });
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: { ...row, text: chineseRaw, raw_text: chineseRaw, route_kind: "translation" },
    });
    writes.length = 0;
    window.electronAPI.updateTranscriptionText = async (_id, text, rawText) => {
      writes.push([text, rawText]);
      return { success: true, transcription: { ...row, text, raw_text: rawText } };
    };
    await retry(row.id);
    assert.deepEqual(writes, [[chineseClean, chineseRaw]]);
    assert.equal(displayedRow.text, chineseClean);

    // Switching workspaces mid-cleanup in a translation retry aborts before translate runs.
    const { useEnterpriseIdentityStore, inferenceRoutingKey } = enterpriseIdentityModule;
    useEnterpriseIdentityStore.setState({
      accountId: "member",
      workspaceId: "workspace-a",
      authGeneration: 1,
      status: "ready",
      managedScopes: ["dictationCleanup", "dictationTranslation"],
      enforcedScopes: ["dictationCleanup", "dictationTranslation"],
      config: {
        workspaceId: "workspace-a",
        generation: 1,
        providers: [
          {
            provider: "anthropic",
            mode: "managed_required",
            allowManualSetup: false,
            config: {
              allowedModels: ["claude-sonnet-4-6"],
              scopeDefaults: {
                dictationCleanup: "claude-sonnet-4-6",
                dictationTranslation: "claude-sonnet-4-6",
              },
            },
          },
        ],
      },
    });
    assert.equal(inferenceRoutingKey("dictationCleanup"), "managed:member:workspace-a");
    assert.equal(inferenceRoutingKey("dictationTranslation"), "managed:member:workspace-a");
    const processCalls = [];
    const origProcessText = service.processText.bind(service);
    service.processText = async (_text, _model, _agent, config) => {
      processCalls.push(config?.requestPurpose || "cleanup");
      useEnterpriseIdentityStore.setState({ workspaceId: "workspace-b" });
      throw new Error("cleanup failed on workspace switch");
    };
    toasts.length = 0;
    writes.length = 0;
    await retry(row.id);
    service.processText = origProcessText;
    useEnterpriseIdentityStore.setState({
      accountId: null,
      workspaceId: null,
      managedScopes: [],
      enforcedScopes: [],
      config: null,
    });
    assert.deepEqual(
      processCalls,
      ["cleanup"],
      "translation must not run in workspace B after workspace switch during cleanup"
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(toasts, []);

    // British English retry converts leftover US spellings while preserving custom dictionary phrases and triggers.
    const usRaw = "My favorite color is at World Trade Center near the center.";
    useSettingsStore.setState({
      useDictationTranslation: false,
      preferredLanguage: "en-GB",
      englishVariantPreference: "as-transcribed",
      customDictionary: ["World Trade Center"],
      snippets: [{ trigger: "my favorite color", replacement: "blue" }],
      sharedDictionaryHints: { space: [], workspace: [] },
    });
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: { ...row, text: usRaw, raw_text: usRaw, route_kind: "cleanup" },
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: usRaw });
    window.electronAPI.updateTranscriptionText = async (_id, text, rawText) => ({
      success: true,
      transcription: { ...row, text, raw_text: rawText },
    });
    await retry(row.id);
    assert.equal(displayedRow.text, "My favorite color is at World Trade Center near the centre.");

    // Gemini Smart retry forwards geminiTranscriptionMode and skips redundant standard cleanup
    // unless a custom cleanup prompt or workspace policy requires the app's own pass.
    useSettingsStore.setState({
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "gemini",
      cloudTranscriptionModel: "gemini-transcribe-1",
      geminiTranscriptionMode: "smart",
      useCleanupModel: true,
      toneStyleEnabled: false,
      customPrompts: { cleanup: "" },
      preferredLanguage: "en",
    });
    let geminiCleanupCalls = 0;
    window.electronAPI.processLocalReasoning = async () => {
      geminiCleanupCalls += 1;
      return { success: true, text: CLEAN };
    };
    window.electronAPI.retryTranscription = async (_id, settings) => {
      retrySettings = settings;
      return { success: true, transcription: row, geminiSmart: true };
    };
    window.electronAPI.updateTranscriptionText = async (_id, text, rawText) => {
      writes.push([text, rawText]);
      return { success: true, transcription: { ...row, text, raw_text: rawText } };
    };
    writes.length = 0;
    await retry(row.id);
    assert.equal(retrySettings.geminiTranscriptionMode, "smart");
    assert.equal(geminiCleanupCalls, 0);
    assert.deepEqual(writes, []);

    useSettingsStore.setState({ customPrompts: { cleanup: "Use bullet points." } });
    await retry(row.id);
    assert.equal(retrySettings.geminiTranscriptionMode, "verbatim");
    assert.equal(geminiCleanupCalls, 1);
    assert.deepEqual(writes, [[CLEAN, RAW]]);

    useSettingsStore.setState({ customPrompts: { cleanup: "" } });
    usePolicyStore.setState({
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["local", "providers"], allowedByokProviders: ["openai"] },
      }),
    });
    writes.length = 0;
    await retry(row.id);
    assert.equal(retrySettings.geminiTranscriptionMode, "verbatim");
    assert.equal(geminiCleanupCalls, 2);
    assert.deepEqual(writes, [[CLEAN, RAW]]);
    usePolicyStore.setState({ status: "unmanaged", policy: null });
  });

  await t.test("dictionary prompt-copy leak fails cleanup across providers", async () => {
    setCustomPrompt("");
    useSettingsStore.setState({
      customDictionary: ["OpenWhispr", "Parakeet", "Electron"],
      snippets: [{ trigger: "Review this PR", replacement: "Critically review this PR." }],
      sharedDictionaryHints: { space: ["GCP", "SOTA", "SOC2"], workspace: [] },
    });
    const raw = "it says you can search open or installed websites or type in a URL";
    const leakedPersonal =
      "It says you can search OpenWhispr, Parakeet, Electron, or type in a URL.";
    const leakedShared = "It says you can search GCP, SOTA, SOC2, or type in a URL.";
    window.electronAPI.processLocalReasoning = async () => ({
      success: true,
      text: leakedPersonal,
    });
    window.electronAPI.cloudReason = async () => ({ success: true, text: leakedShared });

    await assert.rejects(
      service.processText(raw, "openwhispr-text-edit-2b-v1-q4_k_m", null, {
        provider: "local",
        inferenceScope: "dictationCleanup",
      }),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
      }
    );
    // Per-app customStyle still layers onto built-in cleanup, so dictionary-leak validation stays active.
    await assert.rejects(
      service.processText(raw, "openwhispr-text-edit-2b-v1-q4_k_m", null, {
        provider: "local",
        inferenceScope: "dictationCleanup",
        toneStyle: {
          enabled: true,
          tone: "direct",
          structure: "sentences",
          customStyle: "Keep it crisp.",
          fromAppRule: true,
        },
      }),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
      }
    );
    await assert.rejects(
      service.processText(raw, "", null, {
        provider: "openwhispr",
        inferenceScope: "dictationCleanup",
      }),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
      }
    );

    // Chinese Simplified <-> Traditional conversion must not falsely trigger leak rejection.
    useSettingsStore.setState({
      customDictionary: ["軟體", "網路"],
      sharedDictionaryHints: { space: [], workspace: [] },
    });
    window.electronAPI.processLocalReasoning = async () => ({
      success: true,
      text: "我們使用軟體、網路和資料。",
    });
    const converted = await service.processText(
      "我们使用软件、网络和资料",
      "openwhispr-text-edit-2b-v1-q4_k_m",
      null,
      {
        provider: "local",
        inferenceScope: "dictationCleanup",
        cleanupScript: "traditional",
      }
    );
    assert.equal(converted, "我們使用軟體、網路和資料。");
  });
});
