const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildLocalWhisperDictionaryPrompt,
  transcribeWithDictionary,
} = require("../../src/helpers/localWhisperDictionary");

const DICT = ["OpenWhispr", "Parakeet", "Alcahest", "Chromium", "TypeScript", "Electron"];

function fakeManager(outcomes) {
  const calls = [];
  return {
    calls,
    async transcribeLocalWhisper(audio, options) {
      calls.push({ audio, options });
      return outcomes[calls.length - 1] ?? outcomes.at(-1);
    },
  };
}

test("builds a comma-joined prompt, null for an empty or non-array dictionary", async () => {
  assert.equal(await buildLocalWhisperDictionaryPrompt(DICT), DICT.join(", "));
  assert.equal(await buildLocalWhisperDictionaryPrompt([]), null);
  assert.equal(await buildLocalWhisperDictionaryPrompt([[], [], []]), null);
  assert.equal(await buildLocalWhisperDictionaryPrompt([" ", 3, null]), null);
  assert.equal(await buildLocalWhisperDictionaryPrompt(null), null);
  assert.equal(await buildLocalWhisperDictionaryPrompt("OpenWhispr"), null);
});

test("deduplicates entries case/NFC-insensitively with higher tiers winning", async () => {
  const prompt = await buildLocalWhisperDictionaryPrompt([
    ["OpenWhispr", " openwhispr ", "Café"],
    ["OPENWHISPR", "Cafe\u0301", "SpaceTerm"],
    ["spaceterm", "WorkspaceTerm"],
  ]);
  assert.equal(prompt, "WorkspaceTerm, SpaceTerm, OpenWhispr, Café");
});

test("places personal words at the tail and caps shared tiers to the decoder window", async () => {
  const personal = ["MySurname", "MyCompany"];
  const space = Array.from({ length: 120 }, (_, i) => `SpaceTerm${i}`);
  const workspace = ["WorkspaceOverflow"];
  const prompt = await buildLocalWhisperDictionaryPrompt([personal, space, workspace]);

  assert.ok(prompt.endsWith("MySurname, MyCompany"));
  assert.ok(prompt.length <= 550);
  assert.equal(prompt.includes("WorkspaceOverflow"), false);
});

test("keeps personal words whole when they exceed the shared window so newest words survive at the tail", async () => {
  const personal = Array.from({ length: 120 }, (_, i) => `PersonalWord${i}`);
  const prompt = await buildLocalWhisperDictionaryPrompt([personal, ["SharedDropped"]]);

  assert.ok(prompt.endsWith("PersonalWord119"));
  assert.equal(prompt.includes("SharedDropped"), false);
});

test("passes the dictionary as initialPrompt, keeps other options, and never mutates caller options", async () => {
  const m = fakeManager([{ success: true, text: "Das ist ein normaler Satz." }]);
  const opts = { model: "turbo", language: "de", vadEnabled: true };
  const r = await transcribeWithDictionary(m, "buf", opts, DICT);
  assert.equal(r.text, "Das ist ein normaler Satz.");
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.calls[0].options, {
    model: "turbo",
    language: "de",
    vadEnabled: true,
    initialPrompt: DICT.join(", "),
  });
  assert.equal("initialPrompt" in opts, false);
});

test("handles undefined options cleanly", async () => {
  const m = fakeManager([{ success: true, text: "Hallo" }]);
  const r = await transcribeWithDictionary(m, "buf", undefined, DICT);
  assert.equal(r.text, "Hallo");
  assert.deepEqual(m.calls[0].options, { initialPrompt: DICT.join(", ") });
});

test("empty dictionary: no initialPrompt", async () => {
  const m = fakeManager([{ success: true, text: "Hallo" }]);
  await transcribeWithDictionary(m, "buf", { model: "turbo" }, []);
  assert.equal("initialPrompt" in m.calls[0].options, false);
});

test("explicit non-empty initialPrompt is kept; whitespace-only initialPrompt is ignored", async () => {
  const m1 = fakeManager([{ success: true, text: "Hallo" }]);
  await transcribeWithDictionary(m1, "buf", { initialPrompt: "mine" }, DICT);
  assert.equal(m1.calls[0].options.initialPrompt, "mine");

  const m2 = fakeManager([{ success: true, text: "Hallo" }]);
  await transcribeWithDictionary(m2, "buf", { model: "turbo", initialPrompt: "   " }, DICT);
  assert.equal(m2.calls[0].options.initialPrompt, DICT.join(", "));

  const m3 = fakeManager([{ success: true, text: "Hallo" }]);
  await transcribeWithDictionary(m3, "buf", { model: "turbo", initialPrompt: "   " }, []);
  assert.equal("initialPrompt" in m3.calls[0].options, false);
});

test("echo: retries without prompt and with vadEnabled=false", async () => {
  const m = fakeManager([
    { success: true, text: DICT.join(", ") },
    { success: true, text: "Guten Tag" },
  ]);
  const r = await transcribeWithDictionary(m, "buf", { model: "turbo", vadEnabled: true }, DICT);
  assert.equal(r.text, "Guten Tag");
  assert.equal(m.calls.length, 2);
  assert.equal("initialPrompt" in m.calls[1].options, false);
  assert.equal(m.calls[1].options.vadEnabled, false);
});

test("personal-only tail echo is caught even when shared tiers were in the prompt", async () => {
  const personal = ["Schellhas", "Kisfeld", "Consulting"];
  const shared = Array.from({ length: 15 }, (_, i) => `TeamWord${i}`);
  const m = fakeManager([
    { success: true, text: personal.join(", ") },
    { success: true, text: "Echter Text" },
  ]);
  const r = await transcribeWithDictionary(m, "buf", { vadEnabled: true }, [personal, shared, []]);
  assert.equal(r.text, "Echter Text");
  assert.equal(m.calls.length, 2);
  assert.equal(m.calls[1].options.vadEnabled, false);
});

test("echo with onEcho=discard: empty text, no retry", async () => {
  const m = fakeManager([{ success: true, text: DICT.join(", ") }]);
  const r = await transcribeWithDictionary(m, "buf", {}, DICT, { onEcho: "discard" });
  assert.equal(r.success, true);
  assert.equal(r.text, "");
  assert.equal(m.calls.length, 1);
});

test("live preview (onEcho=discard) drops looped, dangling-comma, and consecutive-run prompt fragments", async () => {
  for (const hallu of [
    "OpenWhispr, OpenWhispr, OpenWhispr",
    "OpenWhispr, ",
    "OpenWhispr, Parakeet, Alcahest",
  ]) {
    const m = fakeManager([{ success: true, text: hallu }]);
    const r = await transcribeWithDictionary(m, "buf", {}, DICT, { onEcho: "discard" });
    assert.equal(r.success, true, hallu);
    assert.equal(r.text, "", hallu);
    assert.equal(m.calls.length, 1, hallu);
  }
});

test("single-term dictionary protects real speech while still eliminating silence echoes and loops", async () => {
  const single = ["OpenWhispr"];

  // Live preview: spoken single word survives, looped repetition and dangling
  // comma fragments are dropped (including with shared tiers present).
  const previewWord = fakeManager([{ success: true, text: "OpenWhispr" }]);
  assert.equal(
    (await transcribeWithDictionary(previewWord, "buf", {}, single, { onEcho: "discard" })).text,
    "OpenWhispr"
  );
  const previewLoop = fakeManager([{ success: true, text: "OpenWhispr, OpenWhispr, OpenWhispr" }]);
  assert.equal(
    (await transcribeWithDictionary(previewLoop, "buf", {}, single, { onEcho: "discard" })).text,
    ""
  );
  for (const dict of [single, [single, ["SpaceTerm1", "SpaceTerm2"], []]]) {
    const previewDangling = fakeManager([{ success: true, text: "OpenWhispr, " }]);
    assert.equal(
      (await transcribeWithDictionary(previewDangling, "buf", {}, dict, { onEcho: "discard" }))
        .text,
      ""
    );
  }

  // Retry path: spoken word keeps pass-1 spelling when prompt-free retry splits it.
  const retrySplit = fakeManager([
    { success: true, text: "OpenWhispr" },
    { success: true, text: "Open Whisper" },
  ]);
  assert.equal((await transcribeWithDictionary(retrySplit, "buf", {}, single)).text, "OpenWhispr");

  // Retry path: true silence echo drops when pass-2 returns no speech.
  const retrySilence = fakeManager([
    { success: true, text: "OpenWhispr" },
    { success: false, message: "No audio detected" },
  ]);
  assert.equal((await transcribeWithDictionary(retrySilence, "buf", {}, single)).success, false);

  // Retry path: VAD-stripped multi-word sentence is recovered by pass-2.
  const retrySentence = fakeManager([
    { success: true, text: "OpenWhispr" },
    { success: true, text: "Hello everyone welcome to the demo" },
  ]);
  assert.equal(
    (await transcribeWithDictionary(retrySentence, "buf", { vadEnabled: true }, single)).text,
    "Hello everyone welcome to the demo"
  );
});

test("retry path handles looped and consecutive-run fragments without dropping real dictation", async () => {
  const loopedSilence = fakeManager([
    { success: true, text: "OpenWhispr, OpenWhispr, OpenWhispr" },
    { success: false, message: "No audio detected" },
  ]);
  assert.equal((await transcribeWithDictionary(loopedSilence, "buf", {}, DICT)).success, false);

  const loopedSpeech = fakeManager([
    { success: true, text: "OpenWhispr, OpenWhispr, OpenWhispr" },
    { success: true, text: "Guten Tag" },
  ]);
  assert.equal((await transcribeWithDictionary(loopedSpeech, "buf", {}, DICT)).text, "Guten Tag");

  const realRun = fakeManager([
    { success: true, text: "OpenWhispr, Parakeet, Alcahest" },
    { success: true, text: "Open Whisper, Parakeet, Alcahest" },
  ]);
  assert.equal(
    (await transcribeWithDictionary(realRun, "buf", {}, DICT)).text,
    "OpenWhispr, Parakeet, Alcahest"
  );

  const danglingSilence = fakeManager([
    { success: true, text: "OpenWhispr, " },
    { success: false, message: "No audio detected" },
  ]);
  assert.equal((await transcribeWithDictionary(danglingSilence, "buf", {}, DICT)).success, false);
  assert.equal(danglingSilence.calls.length, 2);
  assert.equal(danglingSilence.calls[1].options.vadEnabled, false);
});

test("strips trailing dictionary prompt recitals after real speech", async () => {
  const mRetry = fakeManager([
    { success: true, text: "Thanks for joining today. OpenWhispr, Parakeet." },
  ]);
  const r1 = await transcribeWithDictionary(mRetry, "buf", {}, DICT);
  assert.equal(r1.text, "Thanks for joining today.");
  assert.equal(mRetry.calls.length, 1);

  const mDiscard = fakeManager([
    { success: true, text: "Thanks for joining today. OpenWhispr, Parakeet." },
  ]);
  const r2 = await transcribeWithDictionary(mDiscard, "buf", {}, DICT, { onEcho: "discard" });
  assert.equal(r2.text, "Thanks for joining today.");
  assert.equal(mDiscard.calls.length, 1);
});

test("a stripped recital takes the segments that still hold it with it", async () => {
  const manager = fakeManager([
    {
      success: true,
      text: "Thanks for joining today. OpenWhispr, Parakeet.",
      segments: [
        { start: 0, end: 1, text: "Thanks for joining today." },
        { start: 1, end: 2, text: "OpenWhispr, Parakeet." },
      ],
    },
  ]);
  const result = await transcribeWithDictionary(manager, "buf", { segments: true }, DICT);
  assert.deepEqual(result, { success: true, text: "Thanks for joining today." });
});

test("aborted signal skips echo retry", async () => {
  const controller = new AbortController();
  const calls = [];
  const m = {
    async transcribeLocalWhisper(_audio, options) {
      calls.push(options);
      controller.abort();
      return { success: true, text: DICT.join(", ") };
    },
  };
  const r = await transcribeWithDictionary(m, "buf", { signal: controller.signal }, DICT);
  assert.equal(calls.length, 1);
  assert.equal(r.text, DICT.join(", "));
});

test("failure, blank-text, and null results pass through untouched; invalid onEcho throws", async () => {
  for (const outcome of [{ success: false, error: "boom" }, { success: true, text: "   " }, null]) {
    const m = fakeManager([outcome]);
    assert.equal(await transcribeWithDictionary(m, "buf", {}, DICT), outcome);
    assert.equal(m.calls.length, 1);
  }

  const m = fakeManager([{ success: true, text: "Hallo" }]);
  await assert.rejects(
    transcribeWithDictionary(m, "buf", {}, DICT, { onEcho: "drop" }),
    RangeError
  );
});

// ---- Meeting chunks -------------------------------------------------------
const {
  createMeetingPromptContext,
  buildMeetingChunkPrompt,
  transcribeMeetingChunkWithPrompt,
} = require("../../src/helpers/localWhisperDictionary");

const DE_DICT = ["Schellhas van Kisfeld", "Schellhas Consulting", "OpenWhispr"];

test("meeting prompt: dictionary first, previous chunk's tail last", async () => {
  const { prompt } = await buildMeetingChunkPrompt(DE_DICT, "wir sprachen über die Angebote.");
  assert.equal(prompt, `${DE_DICT.join(", ")} wir sprachen über die Angebote.`);
});

test("meeting prompt: context alone without a dictionary, null with neither", async () => {
  assert.equal((await buildMeetingChunkPrompt([], "hallo zusammen")).prompt, "hallo zusammen");
  assert.equal((await buildMeetingChunkPrompt([], "")).prompt, null);
});

test("meeting prompt: a small dictionary leaves room for a bounded context tail", async () => {
  const small = await buildMeetingChunkPrompt(DE_DICT, "wort ".repeat(100));
  assert.ok(small.prompt.startsWith(DE_DICT.join(", ")));
  assert.ok(small.contextTail.length <= 200);
  assert.ok(small.prompt.length <= 550);
});

test("meeting prompt: a dictionary that fills the window is sent whole, without context", async () => {
  const many = Array.from({ length: 400 }, (_, i) => `Wort${i}`);
  const full = await buildMeetingChunkPrompt(many, "wir sprachen über die Angebote.");
  assert.equal(full.contextTail, "");
  assert.equal(full.prompt, await buildLocalWhisperDictionaryPrompt(many));
  assert.ok(full.prompt.endsWith("Wort399"));
});

test("meeting prompt: personal words follow shared ones, context comes last", async () => {
  const { prompt } = await buildMeetingChunkPrompt(
    [["Kisfeld"], ["Teamwort"], ["Firmenwort"]],
    "und dann."
  );
  assert.equal(prompt, "Firmenwort, Teamwort, Kisfeld und dann.");
});

test("meeting context: per source, word-boundary tail, reset clears", () => {
  const ctx = createMeetingPromptContext();
  ctx.remember("mic", "eins zwei drei");
  ctx.remember("system", `${"x".repeat(150)} anfang ${"y".repeat(10)} ende`);
  assert.equal(ctx.get("mic"), "eins zwei drei");
  assert.ok(ctx.get("system").length <= 200);
  assert.ok(!ctx.get("system").startsWith("xx") || ctx.get("system").length <= 200);
  ctx.remember("mic", "   ");
  assert.equal(ctx.get("mic"), "eins zwei drei");
  ctx.reset();
  assert.equal(ctx.get("mic"), "");
  assert.equal(ctx.get("system"), "");
});

test("meeting chunk: sends dictionary + context as initialPrompt", async () => {
  const m = fakeManager([{ success: true, text: "Das ist der nächste Satz." }]);
  const r = await transcribeMeetingChunkWithPrompt(
    m,
    "wav",
    { model: "turbo", language: "de", segments: true },
    DE_DICT,
    "vorheriger Satz."
  );
  assert.equal(r.text, "Das ist der nächste Satz.");
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0].options.initialPrompt, `${DE_DICT.join(", ")} vorheriger Satz.`);
  assert.equal(m.calls[0].options.segments, true);
});

test("meeting chunk: no dictionary and no context sends no prompt", async () => {
  const m = fakeManager([{ success: true, text: "Hallo." }]);
  await transcribeMeetingChunkWithPrompt(m, "wav", { model: "turbo" }, [], "");
  assert.equal("initialPrompt" in m.calls[0].options, false);
});

test("meeting chunk: a recited dictionary is decoded again without the prompt", async () => {
  const m = fakeManager([
    { success: true, text: DE_DICT.join(", ") },
    { success: true, text: "Guten Tag." },
  ]);
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", { model: "turbo" }, DE_DICT, "ctx");
  assert.equal(r.text, "Guten Tag.");
  assert.equal(m.calls.length, 2);
  assert.equal("initialPrompt" in m.calls[1].options, false);
});

test("meeting chunk: a recited fragment of the dictionary is retried", async () => {
  const m = fakeManager([
    { success: true, text: "Schellhas Consulting, " },
    { success: true, text: "" },
  ]);
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", { model: "turbo" }, DE_DICT, "");
  assert.equal(r.text, "");
  assert.equal(m.calls.length, 2);
});

test("meeting chunk: a repeat of the context is retried without prompt", async () => {
  const m = fakeManager([
    { success: true, text: "wir sprachen über die Angebote" },
    { success: true, text: "Ja, genau." },
  ]);
  const r = await transcribeMeetingChunkWithPrompt(
    m,
    "wav",
    { model: "turbo" },
    [],
    "gestern wir sprachen über die Angebote."
  );
  assert.equal(r.text, "Ja, genau.");
  assert.equal(m.calls.length, 2);
});

test("meeting chunk: real speech containing a dictionary name is kept", async () => {
  const m = fakeManager([
    { success: true, text: "Ich arbeite bei Schellhas Consulting in Berlin." },
  ]);
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", { model: "turbo" }, DE_DICT, "x y z");
  assert.equal(r.text, "Ich arbeite bei Schellhas Consulting in Berlin.");
  assert.equal(m.calls.length, 1);
});

test("meeting chunk: failures and empty results pass through untouched", async () => {
  const m = fakeManager([{ success: false, error: "boom" }]);
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", {}, DE_DICT, "");
  assert.equal(r.success, false);
  assert.equal(m.calls.length, 1);
});

test("meeting chunk: a recital of only the personal words is retried, keeping VAD", async () => {
  const shared = Array.from({ length: 20 }, (_, i) => `Teamwort${i}`);
  const m = fakeManager([
    { success: true, text: DE_DICT.join(", ") },
    { success: true, text: "Guten Tag." },
  ]);
  const options = { model: "turbo", vadEnabled: true };
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", options, [DE_DICT, shared], "");
  assert.equal(r.text, "Guten Tag.");
  assert.equal(m.calls[1].options.vadEnabled, true);
});

test("meeting chunk: a trailing recital is caught while context is in the prompt", async () => {
  const m = fakeManager([
    { success: true, text: `Bis morgen. ${DE_DICT.slice(0, 2).join(", ")}` },
    { success: true, text: "Bis morgen." },
  ]);
  const r = await transcribeMeetingChunkWithPrompt(m, "wav", {}, DE_DICT, "vorheriger Satz.");
  assert.equal(r.text, "Bis morgen.");
  assert.equal(m.calls.length, 2);
});

test("meeting chunk: one spoken dictionary entry keeps its spelling", async () => {
  const cases = [
    ["Open Whisper.", "OpenWhispr"],
    ["", ""],
    ["Das war OpenWhisper von gestern.", "Das war OpenWhisper von gestern."],
  ];
  for (const [unprompted, expected] of cases) {
    const m = fakeManager([
      { success: true, text: "OpenWhispr" },
      { success: true, text: unprompted },
    ]);
    const r = await transcribeMeetingChunkWithPrompt(m, "wav", {}, ["OpenWhispr"], "");
    assert.equal(r.text, expected);
    assert.equal(m.calls.length, 2);
  }
});
