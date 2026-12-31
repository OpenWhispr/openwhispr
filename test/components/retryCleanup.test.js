const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("cleanup retry uses the saved raw text without audio, transcription or paste", async (t) => {
  const row = {
    id: 7,
    account_id: "account-a",
    client_transcription_id: "first",
    status: "completed",
    has_audio: 0,
    text: "original",
    raw_text: "original",
    error_code: "CLEANUP_FAILED",
  };
  const writes = [];
  const guard = { accountId: "account-a", authGeneration: 7 };
  const listeners = new Set();
  let current = guard;
  let afterRead = () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNoteWriteGuard: async () => current,
        onActiveAccountScopeChanged: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getTranscriptionById: async () => {
          afterRead();
          return row;
        },
        updateTranscriptionText: async (...args) => {
          writes.push(args);
          return { success: true, transcription: { ...row, text: args[1], error_code: null } };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-retry-cleanup-",
    mockModules: {
      "/services/ReasoningService": `
        export default { processText: (...args) => globalThis.__retryCleanup(...args) };
      `,
    },
  });
  const { retrySavedCleanup } = await vite.ssrLoadModule("/components/retryCleanup.ts");
  const { canRetryCleanup } = await vite.ssrLoadModule("/utils/canRetryCleanup.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ useCleanupModel: true, preferredLanguage: "en" });
  t.after(() => {
    delete globalThis.__retryCleanup;
  });
  assert.equal(canRetryCleanup({ ...row, route_kind: "translation" }), false);
  assert.equal(canRetryCleanup({ ...row, raw_text: " " }), false);
  assert.equal(canRetryCleanup({ ...row, error_code: null, text: "edited" }), false);
  assert.equal(canRetryCleanup({ ...row, error_code: null, text: row.raw_text }), true);
  await t.test("retry uses the dictation temperature except for direct Gemini", async () => {
    const { cleanupMode, cleanupProvider } = useSettingsStore.getState();
    const temperatures = [];
    globalThis.__retryCleanup = (_text, _model, _name, config) => {
      temperatures.push(config.temperature);
      return "";
    };
    for (const [mode, provider] of [
      ["providers", "anthropic"],
      ["providers", "gemini"],
      ["self-hosted", "gemini"],
      ["local", "gemini"],
    ]) {
      useSettingsStore.setState({ cleanupMode: mode, cleanupProvider: provider });
      await retrySavedCleanup(row);
    }
    useSettingsStore.setState({ cleanupMode, cleanupProvider });
    assert.deepEqual(temperatures, [0, undefined, 0, 0]);
  });
  globalThis.__retryCleanup = () => {
    throw new Error("provider unavailable");
  };
  assert.equal(await retrySavedCleanup({ ...row, text: "changed" }), undefined);
  await assert.rejects(retrySavedCleanup(row), /provider unavailable/);
  globalThis.__retryCleanup = () => " ";
  assert.equal(await retrySavedCleanup(row), undefined);
  assert.equal(writes.length, 0);
  globalThis.__retryCleanup = (text, _model, _name, config) => {
    assert.equal(text, "original");
    assert.equal(config.requireCompleteOutput, true);
    return "Original.";
  };
  const updated = await retrySavedCleanup(row);
  assert.equal(updated.text, "Original.");
  assert.equal(updated.error_code, null);
  assert.deepEqual(writes, [
    [
      7,
      "Original.",
      "original",
      { ...guard, text: row.text, client_transcription_id: "first", error_code: "CLEANUP_FAILED" },
    ],
  ]);
  // A personal account change must cancel permanently, even if it is reversed
  // before the pending read or the provider promise settles.
  const switchAndReturn = () => {
    for (const listener of listeners) {
      listener({ accountId: "account-b", authGeneration: 8 });
      listener(guard);
    }
  };
  globalThis.__retryCleanup = () => assert.fail("stale transcript sent to provider");
  current = { ...guard, accountId: "account-b" };
  assert.equal(await retrySavedCleanup(row), undefined);
  current = guard;
  afterRead = switchAndReturn;
  assert.equal(await retrySavedCleanup(row), undefined);
  // Main can see the credential change before the renderer gets a broadcast.
  afterRead = () => {
    current = { ...guard, authGeneration: 8 };
  };
  assert.equal(await retrySavedCleanup(row), undefined);
  afterRead = () => {};
  current = guard;
  const { isRequestCancelled } = await vite.ssrLoadModule("/services/ai/requestCancellation.ts");
  globalThis.__retryCleanup = (_text, _model, _name, config) => {
    switchAndReturn();
    assert.equal(isRequestCancelled(config.requestId), true);
    return "Do not save";
  };
  assert.equal(await retrySavedCleanup(row), undefined);
  assert.equal(writes.length, 1);
  assert.equal(listeners.size, 0);

  row.raw_text = "my signature";
  row.text = "Best regards";
  useSettingsStore.setState({
    snippets: [{ trigger: "my signature", replacement: "Best regards" }],
  });
  globalThis.__retryCleanup = (text) => {
    assert.equal(text, "my signature");
    return "My signature.";
  };
  assert.equal((await retrySavedCleanup(row)).text, "Best regards.");
  assert.deepEqual(writes[1].slice(0, 3), [7, "Best regards.", "my signature"]);

  // Recreate the original expansion with synthetic inputs. Only the spoken
  // words may go to the model. No runtime variable should be read on retry.
  const { expandSnippets } = await vite.ssrLoadModule("/utils/snippets.ts");
  const snippets = [
    { trigger: "insert details", replacement: "{{date_iso}} / {{clipboard}} / {{name}}" },
  ];
  useSettingsStore.setState({ snippets });
  row.raw_text = "please send insert details tomorrow";
  row.text = expandSnippets(row.raw_text, snippets, {
    now: new Date(2001, 1, 3, 12),
    clipboard: "first clipboard",
    userName: "First User",
  });
  assert.equal(row.text, "please send 2001-02-03 / first clipboard / First User tomorrow");
  let reads = 0;
  globalThis.window.electronAPI.readClipboard = async () => {
    reads++;
    return "unrelated clipboard";
  };
  globalThis.__retryCleanup = (text) => {
    assert.equal(text, "please send insert details tomorrow");
    return "Please send insert details tomorrow.";
  };
  const retried = await retrySavedCleanup(row);
  assert.equal(reads, 0);
  assert.equal(retried.text, "Please send 2001-02-03 / first clipboard / First User tomorrow.");
  assert.equal(writes[2][2], row.raw_text);
  assert.equal(writes[2][3].text, row.text);

  // A reply that drops the trigger must leave the fallback and marker alone.
  globalThis.__retryCleanup = () => "Please send tomorrow.";
  assert.equal(await retrySavedCleanup(row), undefined);
  assert.equal(writes.length, 3);

  // The original fallback was converted to Simplified without any snippets.
  useSettingsStore.setState({
    preferredLanguage: "auto",
    chineseScriptPreference: "traditional",
    snippets: [],
  });
  row.raw_text = "這是一個關於漢語的測試";
  row.text = "这是一个关于汉语的测试";
  globalThis.__retryCleanup = (text) => {
    assert.equal(text, row.raw_text);
    return text + "。";
  };
  const converted = await retrySavedCleanup(row);
  assert.equal(converted?.text, row.raw_text + "。");
  assert.equal(converted.error_code, null);

  await t.test("a script switch preserves the recorded snippet in the new script", async () => {
    const snippets = [{ trigger: "stamp", replacement: "{{clipboard}}" }];
    const traditional = "這是一個關於漢語的測試";
    const simplified = "这是一个关于汉语的测试";
    for (const [preference, original, target] of [
      ["traditional", simplified, traditional],
      ["simplified", traditional, simplified],
    ]) {
      useSettingsStore.setState({ chineseScriptPreference: preference, snippets });
      row.raw_text = target + " stamp";
      row.text = expandSnippets(original + " stamp", snippets, { clipboard: "舊汉 TEST" });
      const count = writes.length;
      const result = await retrySavedCleanup(row);
      assert.equal(result?.text, target + " 舊汉 TEST。");
      assert.equal(result.error_code, null);
      assert.equal(writes.length, count + 1);
      assert.equal(writes.at(-1)[2], row.raw_text);
      assert.equal(writes.at(-1)[3].text, row.text);
    }
  });

  await t.test("today's language and Sarvam mode cannot translate a saved recording", async () => {
    useSettingsStore.setState({
      preferredLanguage: "zh-TW",
      sarvamMode: "translate",
      snippets: [],
    });
    row.raw_text = row.text = "会議の資料を確認してください";
    globalThis.__retryCleanup = (text, _model, _name, config) => {
      assert.equal(config.language, "auto");
      return text + "。";
    };
    for (const provider of ["whisper", "sarvam"]) {
      row.provider = provider;
      const result = await retrySavedCleanup(row);
      assert.equal(result?.text, row.raw_text + "。");
    }
    delete row.provider;
  });

  await t.test(
    "a Chinese trigger can change script without changing its recorded value",
    async () => {
      for (const [language, prefix, trigger, cleaned, expected] of [
        ["zh-TW", "这是 ", "标签", "這是 標籤。", "這是 舊汉 TEST。"],
        ["zh-CN", "這是 ", "標籤", "这是 标签。", "这是 舊汉 TEST。"],
        ["zh-TW", "", "标签", "標籤。", "舊汉 TEST。"],
      ]) {
        const snippets = [{ trigger, replacement: "{{clipboard}}" }];
        useSettingsStore.setState({ preferredLanguage: language, snippets });
        row.raw_text = prefix + trigger;
        row.text = expandSnippets(row.raw_text, snippets, { clipboard: "舊汉 TEST" });
        globalThis.__retryCleanup = () => cleaned;
        const result = await retrySavedCleanup(row);
        assert.equal(result?.text, expected);
        assert.equal(result.error_code, null);
      }
    }
  );

  await t.test(
    "ambiguous or separately configured Chinese triggers cannot swap values",
    async () => {
      for (const other of ["髮", "发"]) {
        useSettingsStore.setState({
          preferredLanguage: "zh-CN",
          snippets: ["發", other].map((trigger) => ({ trigger, replacement: "{{clipboard}}" })),
        });
        row.raw_text = "發";
        row.text = "recorded";
        globalThis.__retryCleanup = () => "发。";
        const count = writes.length;
        assert.equal(await retrySavedCleanup(row), undefined);
        assert.equal(writes.length, count);
      }
    }
  );

  await t.test("conflicting script matches leave the recorded fallback untouched", async () => {
    useSettingsStore.setState({
      preferredLanguage: "auto",
      chineseScriptPreference: "traditional",
      snippets: [
        { trigger: "stamp", replacement: "{{clipboard}}" },
        { trigger: "link", replacement: "{{name}}" },
      ],
    });
    // Either spelling of the separator could be part of a recorded value.
    row.raw_text = "stamp 這是漢語 link";
    row.text = "A 这是汉语 B 這是漢語 C";
    globalThis.__retryCleanup = () => "stamp，這是漢語 link。";
    const count = writes.length;
    assert.equal(await retrySavedCleanup(row), undefined);
    assert.equal(writes.length, count);
  });
  assert.equal(reads, 0);
  assert.equal(listeners.size, 0);
});
