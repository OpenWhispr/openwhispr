const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const DUPLICATE = `**Cleaned transcript:**\n${CLEAN}\n${CLEAN}`;
const MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.cleanupDuplicated";

test("invalid completed cleanup keeps raw text across dictation routes", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-cleanup-output-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { getCleanupLanguageContext } = await vite.ssrLoadModule("/utils/chineseScript.js");
  useSettingsStore.setState({
    useCleanupModel: true,
    cleanupMode: "local",
    cleanupProvider: "local",
    cleanupModel: "test-model",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
    dataRetentionEnabled: true,
  });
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

  await t.test(
    "script-instructed cleanup keeps its script unless the other script remains",
    async () => {
      const manager = createManager();
      delete manager.getEffectiveSttLanguage;
      delete manager.finalizeChineseScript;
      // Counts full conversions, the ones raw text gets.
      let conversions = 0;
      const finalize = manager.finalizeChineseScript.bind(manager);
      manager.finalizeChineseScript = (text, settings, options) => {
        if (!options?.afterCleanup) conversions++;
        return finalize(text, settings, options);
      };
      const raw = "這是繁體中文軟體";
      const clean = "这是为什么？";
      useSettingsStore.setState({
        cleanupMode: "local",
        cleanupProvider: "local",
        cleanupModel: "test-model",
        preferredLanguage: "auto",
        chineseScriptPreference: "simplified",
        customPrompts: { cleanup: "" },
      });
      let prompt;
      window.electronAPI.processLocalReasoning = async (_input, _model, _name, config) => {
        prompt = config.systemPrompt;
        return { success: true, text: clean };
      };
      assert.equal(await manager.processTranscription(clean, "local"), clean);
      assert.equal(conversions, 0);
      assert.match(prompt, /Simplified characters/);
      assert.doesNotMatch(prompt, /Maintain consistent language/);

      // A model that echoes the Traditional transcript is converted like raw text.
      window.electronAPI.processLocalReasoning = async () => ({ success: true, text: raw });
      assert.equal(await manager.processTranscription(raw, "local"), "这是繁体中文软件");

      // Explicit zh-TW: a reply that leaks Simplified characters is corrected.
      useSettingsStore.setState({ preferredLanguage: "zh-TW" });
      window.electronAPI.processLocalReasoning = async () => ({
        success: true,
        text: "這是简体字和软件",
      });
      assert.equal(
        await manager.processTranscription("這是简体字和软件", "local"),
        "這是簡體字和軟體"
      );
      window.electronAPI.processLocalReasoning = async () => ({ success: true, text: "軟件" });
      assert.equal(await manager.processTranscription("軟件", "local"), "軟件");

      // A translation recording cleans up in its source language, and a cleanup reply
      // the translation left unchanged keeps its script.
      useSettingsStore.setState({
        preferredLanguage: "en",
        useDictationTranslation: true,
        translationSourceLanguage: "auto",
        translationTargetLanguage: "en",
        translationMode: "local",
        translationModel: "test-model",
      });
      manager.translationRequested = true;
      const prompts = [];
      window.electronAPI.processLocalReasoning = async (_input, _model, _name, config) => {
        prompts.push(config.systemPrompt);
        return { success: true, text: clean };
      };
      assert.equal(await manager.processTranscription(raw, "local"), clean);
      assert.equal(prompts.length, 2);
      assert.match(prompts[0], /Simplified characters/);
      manager.translationRequested = false;
      useSettingsStore.setState({ preferredLanguage: "auto", useDictationTranslation: false });
      assert.equal(conversions, 0);

      // 們 marks it as Chinese, so the Traditional script pass runs and keeps 軟件.
      const mixed = "我們沒有問題。Meet at 東京駅。軟件";
      useSettingsStore.setState({
        cleanupMode: "providers",
        cleanupProvider: "anthropic",
        cleanupModel: "claude-opus-5-5",
        chineseScriptPreference: "traditional",
      });
      const requests = [];
      window.electronAPI.processAnthropicReasoning = async (input, _model, _agentName, config) => {
        requests.push({ input, prompt: config.systemPrompt });
        return { success: true, text: mixed };
      };
      for (const editedPrompt of ["", "Fix punctuation only."]) {
        useSettingsStore.setState({ customPrompts: { cleanup: editedPrompt } });
        // Prompt Studio runs the selected model with the edited cleanup prompt and
        // the same language context as dictation.
        const { preferredLanguage, chineseScriptPreference } = useSettingsStore.getState();
        const preview = await service.processText(mixed, "claude-opus-5-5", "LocalWhispr", {
          inferenceScope: "dictationCleanup",
          ...getCleanupLanguageContext(preferredLanguage, chineseScriptPreference),
        });
        assert.equal(await manager.processTranscription(mixed, "openai"), preview);
        assert.equal(preview, mixed);
        const [previewRequest, dictationRequest] = requests.splice(0);
        assert.deepEqual(dictationRequest, previewRequest);
        assert.equal(previewRequest.prompt.split("Traditional characters").length, 2);
        assert.ok(previewRequest.input.includes(mixed));
        if (editedPrompt) assert.ok(previewRequest.prompt.includes(editedPrompt));
      }
      useSettingsStore.setState({
        chineseScriptPreference: "simplified",
        customPrompts: { cleanup: "" },
      });
      useSettingsStore.setState({ useCleanupModel: false });
      assert.equal(await manager.processTranscription(raw, "openai"), "这是繁体中文软件");
      useSettingsStore.setState({ useCleanupModel: true });
      useSettingsStore.setState({
        preferredLanguage: "en",
        chineseScriptPreference: "as-transcribed",
      });
    }
  );

  await t.test("local cleanup failure flows through raw fallback and persistence", async () => {
    useSettingsStore.setState({
      cleanupMode: "local",
      cleanupProvider: "local",
      cleanupModel: "test-model",
      customPrompts: { cleanup: "" },
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: DUPLICATE });
    const manager = createManager();
    const result = await manager.processTranscriptionCore(RAW, "local");
    assert.equal(result, RAW);
    assert.equal(manager._takePendingResultExtras().cleanupFailure.messageKey, MESSAGE_KEY);
    let saved;
    window.electronAPI.recordAnalyticsEvent = async () => {};
    window.electronAPI.saveTranscription = async (text, rawText) => {
      saved = { text, rawText };
      return { success: true };
    };
    await manager.saveTranscription(result, RAW);
    assert.deepEqual(saved, { text: RAW, rawText: RAW });
  });
});
