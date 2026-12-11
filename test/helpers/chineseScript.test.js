const test = require("node:test");
const assert = require("node:assert/strict");

async function load() {
  return import("../../src/utils/chineseScript.js");
}

test("normalizeChineseScriptPreference defaults unknown values", async () => {
  const { normalizeChineseScriptPreference } = await load();
  assert.equal(normalizeChineseScriptPreference("simplified"), "simplified");
  assert.equal(normalizeChineseScriptPreference("traditional"), "traditional");
  assert.equal(normalizeChineseScriptPreference("as-transcribed"), "as-transcribed");
  assert.equal(normalizeChineseScriptPreference("nope"), "as-transcribed");
  assert.equal(normalizeChineseScriptPreference(undefined), "as-transcribed");
});

test("resolveChineseScriptTarget: zh-CN / zh-TW override auto preference", async () => {
  const { resolveChineseScriptTarget } = await load();
  assert.equal(resolveChineseScriptTarget("zh-CN", "traditional"), "simplified");
  assert.equal(resolveChineseScriptTarget("zh-TW", "simplified"), "traditional");
  assert.equal(resolveChineseScriptTarget("en", "simplified"), null);
});

test("isChineseText distinguishes Chinese from Japanese and Korean", async () => {
  const { isChineseText } = await load();
  assert.equal(isChineseText("这是简体中文"), true);
  assert.equal(isChineseText("這是繁體中文"), true);
  assert.equal(isChineseText("这是 OpenAI 的 API"), true);
  assert.equal(isChineseText("今天天气很好"), true);
  assert.equal(isChineseText("今天天氣很好"), true);
  assert.equal(isChineseText("Hello 世界"), false);
  assert.equal(isChineseText("Meet at 東京駅"), false);
  assert.equal(isChineseText("東京駅"), false);
  assert.equal(isChineseText("会議資料"), false);
  assert.equal(isChineseText("開発資料"), false);
  assert.equal(isChineseText("設定変更"), false);
  assert.equal(isChineseText("電気"), false);
  assert.equal(isChineseText("資料確認"), false);
  assert.equal(isChineseText("導入試験"), false);
  assert.equal(isChineseText("会議の資料を確認してください"), false);
  assert.equal(isChineseText("今日は時間がありますか"), false);
  assert.equal(isChineseText("한국어 漢字 텍스트"), false);
  assert.equal(isChineseText("hello world"), false);
  assert.equal(isChineseText(""), false);
  assert.equal(isChineseText(undefined), false);
});

test("resolveChineseScriptTarget: auto applies preference only to Chinese text", async () => {
  const { resolveChineseScriptTarget } = await load();
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "這是中文"), "simplified");
  assert.equal(resolveChineseScriptTarget("auto", "traditional", "这是中文"), "traditional");
  assert.equal(resolveChineseScriptTarget("auto", "as-transcribed", "这是中文"), null);
  assert.equal(resolveChineseScriptTarget(undefined, "simplified", "这是中文"), "simplified");
  // Japanese, Korean and non-CJK must never be rewritten. See #975.
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "会議の資料"), null);
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "会議資料"), null);
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "Meet at 東京駅"), null);
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "한국어 漢字"), null);
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "hello world"), null);
});

test("resolveChineseScriptTarget: without text only explicit zh-CN / zh-TW apply", async () => {
  const { resolveChineseScriptTarget } = await load();
  assert.equal(resolveChineseScriptTarget("zh-CN", "as-transcribed"), "simplified");
  assert.equal(resolveChineseScriptTarget("zh-TW", "as-transcribed"), "traditional");
  assert.equal(resolveChineseScriptTarget("auto", "simplified"), null);
  assert.equal(resolveChineseScriptTarget("auto", "traditional"), null);
});

test("resolveCleanupLanguage keeps auto until the transcription language is known", async () => {
  const { resolveCleanupLanguage } = await load();
  // Cleanup must never be told to answer in Chinese before the language is known,
  // so the script preference is deliberately not an input here.
  assert.equal(resolveCleanupLanguage("auto"), "auto");
  assert.equal(resolveCleanupLanguage(""), "auto");
  assert.equal(resolveCleanupLanguage(undefined), "auto");
  assert.equal(resolveCleanupLanguage("zh-CN"), "zh-CN");
  assert.equal(resolveCleanupLanguage("zh-TW"), "zh-TW");
  assert.equal(resolveCleanupLanguage("ja"), "ja");
});

test("cleanup script context uses the requested source and does not need Han detection", async () => {
  const { getCleanupLanguageContext } = await load();
  for (const preference of ["simplified", "traditional"]) {
    assert.deepEqual(getCleanupLanguageContext("auto", preference), {
      language: "auto",
      cleanupScript: preference,
    });
    assert.deepEqual(getCleanupLanguageContext("ja", preference), { language: "ja" });
  }
  for (const preference of [undefined, "as-transcribed", "unknown"]) {
    assert.deepEqual(getCleanupLanguageContext("", preference), { language: "auto" });
  }
  assert.deepEqual(getCleanupLanguageContext("zh-TW", "simplified"), {
    language: "zh-TW",
    cleanupScript: "traditional",
  });
  assert.deepEqual(getCleanupLanguageContext("zh-CN", "traditional"), {
    language: "zh-CN",
    cleanupScript: "simplified",
  });
});

test("applyChineseScriptAfterCleanup keeps a reply in the target script", async () => {
  const { applyChineseScriptAfterCleanup } = await load();
  // A full twp → cn pass would turn 么 into 幺 (#3105).
  assert.equal(await applyChineseScriptAfterCleanup("这是为什么？", "simplified"), "这是为什么？");
  // 著 is Simplified in these words; only the full pass turns 显著 into 显着. 想象,
  // which cn → t writes as 想像, stays too.
  for (const text of ["他是著名的作家。", "效果非常显著。", "我无法想象这是为什么。"]) {
    assert.equal(await applyChineseScriptAfterCleanup(text, "simplified"), text);
  }
  // Regional wording the model chose stays; a full cn → twp pass would rewrite it.
  assert.equal(await applyChineseScriptAfterCleanup("這個軟件", "traditional"), "這個軟件");
  // Taiwan forms such as 說, 戶 and 溫 are Traditional; a full pass writes 軟體 and 使用者.
  for (const text of [
    "我們說這個軟件很好用。",
    "這個用戶的溫度設定。",
    "我在恆生理財部門工作，這個軟件很好用。",
  ]) {
    assert.equal(await applyChineseScriptAfterCleanup(text, "traditional"), text);
  }
  assert.equal(await applyChineseScriptAfterCleanup("Meet at 3pm", "simplified"), "Meet at 3pm");
  assert.equal(await applyChineseScriptAfterCleanup("这是为什么？", null), "这是为什么？");
});

test("applyChineseScriptAfterCleanup converts a reply that kept the other script", async () => {
  const { applyChineseScriptAfterCleanup } = await load();
  assert.equal(
    await applyChineseScriptAfterCleanup("這是繁體中文軟體", "simplified"),
    "这是繁体中文软件"
  );
  assert.equal(await applyChineseScriptAfterCleanup("為什麼", "simplified"), "为什么");
  assert.equal(
    await applyChineseScriptAfterCleanup("這是简体字和软件", "traditional"),
    "這是簡體字和軟體"
  );
});

test("applyChineseScript converts traditional to simplified", async () => {
  const { applyChineseScript } = await load();
  assert.equal(await applyChineseScript("這是繁體中文軟體", "simplified"), "这是繁体中文软件");
});

test("applyChineseScript converts simplified to traditional Taiwan phrases", async () => {
  const { applyChineseScript } = await load();
  assert.equal(await applyChineseScript("这是简体中文软件", "traditional"), "這是簡體中文軟體");
});

test("applyChineseScript leaves non-CJK and empty text alone", async () => {
  const { applyChineseScript } = await load();
  assert.equal(await applyChineseScript("hello world", "simplified"), "hello world");
  assert.equal(await applyChineseScript("", "simplified"), "");
  assert.equal(await applyChineseScript("mixed 軟體 ok", null), "mixed 軟體 ok");
});

test("applyChineseScript is idempotent for the same target", async () => {
  const { applyChineseScript } = await load();
  // Text that is already in the target script must survive untouched, so a
  // transcript never shifts characters just by passing through twice.
  const toSimplified = await applyChineseScript("這是繁體中文軟體", "simplified");
  assert.equal(await applyChineseScript(toSimplified, "simplified"), toSimplified);

  // Ambiguous simplified chars (干/后/面) pick one traditional form; re-running
  // must not pick a different one.
  for (const input of ["干净的头发", "他很干练", "面条和方便面", "皇后在后面"]) {
    const once = await applyChineseScript(input, "traditional");
    assert.equal(await applyChineseScript(once, "traditional"), once, `not idempotent: ${input}`);
  }
});

test("applyChineseScript is a no-op for Japanese and Korean when target is null", async () => {
  const { applyChineseScript, resolveChineseScriptTarget } = await load();
  for (const text of ["会議の資料を確認してください", "한국어 漢字 텍스트"]) {
    const target = resolveChineseScriptTarget("auto", "simplified", text);
    assert.equal(target, null);
    assert.equal(await applyChineseScript(text, target), text);
  }
});

test("Whisper prompt bias and merge", async () => {
  const { getChineseScriptPromptBias, mergeWhisperPrompt } = await load();
  assert.match(getChineseScriptPromptBias("simplified"), /简体/);
  assert.match(getChineseScriptPromptBias("traditional"), /繁體/);
  assert.equal(getChineseScriptPromptBias(null), null);
  assert.equal(mergeWhisperPrompt("foo, bar", "simplified").includes("foo, bar"), true);
  assert.match(mergeWhisperPrompt(null, "simplified"), /简体/);
  assert.equal(mergeWhisperPrompt("foo", null), "foo");
  assert.equal(mergeWhisperPrompt("  ", null), null);
});

test("mergeWhisperPrompt puts the bias first so prompt truncation keeps it", async () => {
  const { mergeWhisperPrompt, getChineseScriptPromptBias } = await load();
  const { GROQ_PROMPT_BYTES } = await import("../../src/utils/dictionaryPromptCap.js");
  const bias = getChineseScriptPromptBias("simplified");
  const dictionary = Array.from({ length: 400 }, (_, i) => `term${i}`).join(", ");
  const prompt = mergeWhisperPrompt(dictionary, "simplified");
  assert.equal(prompt.startsWith(bias), true);

  // audioManager truncates to the provider's budget then back to the last
  // comma; the bias sits ahead of every dictionary word, so it always survives.
  // Groq's is the tightest, so it is the one worth pinning here.
  const MAX_PROMPT_CHARS = GROQ_PROMPT_BYTES;
  assert.equal(prompt.length > MAX_PROMPT_CHARS, true);
  const truncated = prompt.slice(0, MAX_PROMPT_CHARS);
  assert.equal(truncated.slice(0, truncated.lastIndexOf(",")).startsWith(bias), true);
});

// twp→cn reverts 么 to 幺 (OpenCC's Taiwan variant table maps them), so
// already-Simplified text lost every 么 on its way through (#2985).
test("applyChineseScript keeps 么 in Simplified text", async () => {
  const { applyChineseScript } = await load();
  assert.equal(
    await applyChineseScript("为什么 OpenWhispr 这么坑？", "simplified"),
    "为什么 OpenWhispr 这么坑？"
  );
  assert.equal(await applyChineseScript("什么怎么那么", "simplified"), "什么怎么那么");
  assert.equal(await applyChineseScript("為什麼 這麼", "simplified"), "为什么 这么");
  assert.equal(await applyChineseScript("這是繁體中文軟體", "simplified"), "这是繁体中文软件");
});

test("Simplified conversion preserves sentence-final 么 in explicit and auto modes", async () => {
  const { applyChineseScript, resolveChineseScriptTarget } = await load();
  for (const text of ["是么", "对么", "可以么"]) {
    for (const preferredLanguage of ["zh-CN", "auto"]) {
      const target = resolveChineseScriptTarget(preferredLanguage, "simplified", text);
      assert.equal(target, "simplified", `${preferredLanguage}: ${text}`);
      assert.equal(await applyChineseScript(text, target), text, `${preferredLanguage}: ${text}`);
    }
  }
});

test("applyChineseScript preserves legitimate 幺 alongside 么", async () => {
  const { applyChineseScript } = await load();
  for (const text of ["幺蛾子", "幺九", "为什么会有幺蛾子"]) {
    assert.equal(await applyChineseScript(text, "simplified"), text);
  }
});

// On auto, short phrases like 為什麼 had no listed variant and kept their
// Traditional characters despite the Simplified preference (#2985).
test("auto detects 么 / 麼 phrases as Chinese", async () => {
  const { resolveChineseScriptTarget } = await load();
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "為什麼"), "simplified");
  assert.equal(resolveChineseScriptTarget("auto", "simplified", "什麼時候"), "simplified");
  assert.equal(resolveChineseScriptTarget("auto", "traditional", "为什么"), "traditional");
});
