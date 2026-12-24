const test = require("node:test");
const assert = require("node:assert/strict");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const LONG_RAW =
  "the team wants to ship the release next week but the team also wants the tests to pass first so the release might slip to the week after";
const LONG_CLEAN =
  "The team wants to ship the release next week, but the team also wants the tests to pass first, so the release might slip to the week after.";

// #2225: these synthetic cases cover duplication. CUS-227's original raw/final
// pair and configuration are still missing, so example substitution is unverified.
test("cleanup rejects whole-output duplication without requiring a match to raw speech", async () => {
  const { assertValidCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const output of [
    `${CLEAN} ${CLEAN}`,
    `Cleaned transcript:\n${CLEAN}\n\n${CLEAN}`,
    `**Cleaned transcript:**\n${CLEAN}\n**Cleaned transcript:**\n${CLEAN}`,
    `**Cleaned transcript**:\n${CLEAN}\n${CLEAN}`,
    `Can you send me\nCleaned transcript:\nthe report by Friday? ${CLEAN}`,
    `${CLEAN}\n${CLEAN}\nCleaned transcript:`,
    "CAN YOU SEND ME THE REPORT BY FRIDAY!\ncan you send me the report by Friday?",
    "Ｃａｎ you send me the report by Friday?\nCan you send me the report by Friday?",
    "Please send the updated report tomorrow. Please send the updated report tomorrow.",
    "请你明天把修改后的报告发送给项目负责人。请你明天把修改后的报告发送给项目负责人。",
    "Envoyez le rapport complet à Marie demain. Envoyez le rapport complet à Marie demain.",
  ]) {
    assert.throws(
      () => assertValidCleanupOutput(RAW, output),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDuplicated",
      },
      output
    );
  }
  // Filler-heavy speech can be as long as its cleanup said twice, and longer or
  // stuttered speech repeats words without being said twice.
  for (const [raw, output] of [
    ["um so uh basically can you uh like send me the report by friday um yeah", CLEAN],
    [LONG_RAW, LONG_CLEAN],
    [
      "I I I think we we should uh we should move the the meeting to to friday because because the the client is is out on on thursday",
      "I think we should move the meeting to Friday because the client is out on Thursday.",
    ],
  ]) {
    assert.throws(() => assertValidCleanupOutput(raw, `${output} ${output}`), {
      code: "CLEANUP_OUTPUT_INVALID",
    });
  }
});

test("cleanup leaves legitimate, ambiguous, and out-of-scope output alone", async () => {
  const { assertValidCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const [raw, output] of [
    [RAW, CLEAN],
    [RAW, "Please send the report tomorrow. Please send the report tomorrow."],
    [RAW, "I'm sorry, I can't. I'm sorry, I can't."],
    [RAW, `${CLEAN} Can you send me the report by Monday?`],
    [RAW, `Introduction. ${CLEAN} ${CLEAN}`],
    [RAW, `${CLEAN} ${CLEAN} Additional details.`],
    [RAW, `**Cleaned transcript:**\n${CLEAN}`],
    [RAW, `**${CLEAN}**`],
    [RAW, "What's the capital of France?"],
    [RAW, ""],
    [RAW, "  \n "],
    [`${CLEAN} ${CLEAN}`, `${CLEAN.toUpperCase()}\n${CLEAN}`],
    ["Send it Thursday no wait Friday", "Send it Friday."],
    ["déjà vu élève", "Déjà vu, élève."],
    [
      "um please send the report by friday please send the report by friday",
      "Please send the report by Friday. Please send the report by Friday.",
    ],
    [
      "im gonna send the report to marie tomorrow im gonna send the report to marie tomorrow",
      "I'm going to send the report to Marie tomorrow. I'm going to send the report to Marie tomorrow.",
    ],
    [`${LONG_RAW} ${LONG_RAW}`, `${LONG_CLEAN} ${LONG_CLEAN}`],
    [
      "were gonna ship it on friday for sure um were gonna ship it on friday for sure",
      "We're going to ship it on Friday for sure. We're going to ship it on Friday for sure.",
    ],
  ]) {
    assert.doesNotThrow(() => assertValidCleanupOutput(raw, output), output);
  }
});

test("isPlausibleCombinedCleanup rejects partial-session slices on long dictations while assertValidCleanupOutput preserves self-corrections", async () => {
  const { assertValidCleanupOutput, isPlausibleCombinedCleanup } =
    await import("../../src/utils/cleanupOutput.ts");
  // Spoken self-corrections on 30-50 word dictations must never throw in assertValidCleanupOutput.
  const selfCorrectionRaw =
    "Hey Sarah can we move the product sync to Thursday at two thirty PM Eastern actually wait never mind scratch all of that let us just keep it on Friday morning";
  assert.doesNotThrow(() =>
    assertValidCleanupOutput(selfCorrectionRaw, "Hey Sarah, let's just keep it on Friday morning.")
  );

  // A 300-word dictation whose inline gateway cleanup only returned a 12-word tail
  // fails isPlausibleCombinedCleanup so audioManager falls back to /api/reason.
  const longDictation = Array.from(
    { length: 60 },
    (_, i) => `idea${i} about shipping the product`
  ).join(" ");
  const truncatedTail = "Idea58 about shipping the product. Idea59 about shipping the product.";
  assert.equal(isPlausibleCombinedCleanup(longDictation, truncatedTail), false);

  const conciseRewrite = Array.from(
    { length: 30 },
    (_, i) => `Idea${i} about shipping the product.`
  ).join(" ");
  assert.equal(isPlausibleCombinedCleanup(longDictation, conciseRewrite), true);
  assert.equal(isPlausibleCombinedCleanup(RAW, "Friday."), true);
});

test("the wider check rejects an empty answer to real speech", async () => {
  const { assertPlausibleCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const output of ["", "   \n", "..."]) {
    assert.throws(() => assertPlausibleCleanupOutput(RAW, output), {
      code: "CLEANUP_OUTPUT_INVALID",
      messageKey: "hooks.audioRecording.errorDescriptions.cleanupEmptyReply",
    });
  }
});

test("the wider check accepts an empty answer to filler or a few words", async () => {
  const { assertPlausibleCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const raw of ["um uh", "um so yeah uh like okay", "uh thank you", "", "hmm okay so well"]) {
    assert.doesNotThrow(() => assertPlausibleCleanupOutput(raw, ""), raw);
  }
});

test("the wider check rejects an answer far longer than what was said", async () => {
  const { assertPlausibleCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const [raw, output] of [
    [RAW, `${CLEAN} ${CLEAN} ${CLEAN}`],
    [
      "write a haiku about autumn",
      "Crisp leaves drift and fall, golden light on quiet paths, the year breathes out slow.",
    ],
    [
      LONG_RAW,
      `${LONG_CLEAN} Here is a summary of the key points you raised, along with some suggestions for next steps.`,
    ],
  ]) {
    assert.throws(() => assertPlausibleCleanupOutput(raw, output), {
      code: "CLEANUP_OUTPUT_INVALID",
      message: /far more text/,
    });
  }
});

test("the wider check accepts ordinary cleanup, including modest growth", async () => {
  const { assertPlausibleCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  for (const [raw, output] of [
    [RAW, CLEAN],
    [LONG_RAW, LONG_CLEAN],
    // Short dictations may grow past 1.5x while staying short.
    ["thx c u 2moro", "Thanks, see you tomorrow at the office."],
    ["send it", "Send it."],
    // Numbers and abbreviations spelled out.
    ["meet at 3 pm on the 5th re q3 kpis", "Meet at three PM on the fifth regarding Q3 KPIs."],
  ]) {
    assert.doesNotThrow(() => assertPlausibleCleanupOutput(raw, output), output);
  }
});

test("cleanup rejects mid-sentence dictionary prompt-copy leaks", async () => {
  const { assertValidCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");
  const raw =
    "But we need to think about this because it doesn't make sense that the app is selected, but it says you can search open or installed websites or type in a URL.";

  // Exact regression: model latched onto "open" -> "OpenWhispr" and copied the dictionary list.
  assert.throws(
    () =>
      assertValidCleanupOutput(
        raw,
        "But we need to think about this because it doesn't make sense that the app is selected, but it says you can search OpenWhispr, Review this PR, Post a PR approval message, or type in a URL.",
        { dictionaryLists: [["OpenWhispr", "Review this PR", "Post a PR approval message"]] }
      ),
    {
      code: "CLEANUP_OUTPUT_INVALID",
      messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
    }
  );

  // Two-word personal dictionary list leak without snippets.
  assert.throws(
    () =>
      assertValidCleanupOutput(
        "It says you can search open or type in a URL.",
        "It says you can search OpenWhispr, Parakeet, or type in a URL.",
        { dictionaryLists: [["OpenWhispr", "Parakeet", "Electron"]] }
      ),
    {
      code: "CLEANUP_OUTPUT_INVALID",
      messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
    }
  );

  // Shared team dictionary JSON-formatted leak, curly-quoted, semicolon, newline/bullet, CJK, and symbol leaks.
  for (const [leakedRaw, leakedOutput, list] of [
    [
      "we should deploy this soon",
      'We should deploy this to ["GCP","SOTA","SOC2"] soon.',
      ["GCP", "SOTA", "SOC2", "Orukeet"],
    ],
    [
      "we should check it soon",
      "We should check “OpenWhispr”, “Parakeet” soon.",
      ["OpenWhispr", "Parakeet"],
    ],
    [
      "we should check it soon",
      "We should check OpenWhispr; Parakeet soon.",
      ["OpenWhispr", "Parakeet"],
    ],
    [
      "we should check it soon",
      "We should check\nOpenWhispr\nParakeet\nElectron\nsoon.",
      ["OpenWhispr", "Parakeet", "Electron"],
    ],
    [
      "we should check it soon",
      "We should check\n- OpenWhispr\n- Parakeet\n- Electron\nsoon.",
      ["OpenWhispr", "Parakeet", "Electron"],
    ],
    ["we should check it soon", "We should check C++, C#, Rust soon.", ["C++", "C#", "Rust"]],
    ["we should check it soon", "We should check @alice, @bob soon.", ["@alice", "@bob"]],
    ["we should check it soon", "We should check #general, #random soon.", ["#general", "#random"]],
    ["we should check it soon", "We should check /review, /ship soon.", ["/review", "/ship"]],
    ["we should check it soon", "We should check $NVDA, $AAPL soon.", ["$NVDA", "$AAPL"]],
    [
      "we should check it soon",
      "We should check Dr. Smith, Mr. Jones soon.",
      ["Dr. Smith", "Mr. Jones"],
    ],
    ["we should check it soon", "We should check AT&T, R&D soon.", ["AT&T", "R&D"]],
    ["we should check it soon", "We should check U.S.A., U.K. soon.", ["U.S.A.", "U.K."]],
    ["we should check it soon", "We should check foo–bar, baz–qux soon.", ["foo–bar", "baz–qux"]],
    [
      "we should check it soon",
      "We should check **Kubernetes**, **PostgreSQL** soon.",
      ["Kubernetes", "PostgreSQL"],
    ],
    ["我们应该检查一下。", "我们应该检查超微、英伟达、特斯拉显卡。", ["超微", "英伟达", "特斯拉"]],
    // The words after the leak are spoken twice, so the nearer copy must anchor it.
    [
      "check the open or uh installed websites and then the closed or installed websites too",
      "Check the OpenWhispr, Parakeet, Electron, Kubernetes, Qdrant or installed websites and then the closed or installed websites too.",
      ["OpenWhispr", "Parakeet", "Electron", "Kubernetes", "Qdrant"],
    ],
    // The list carries on past the entries that were spoken.
    [
      "we use open whisper parakeet and electron",
      "We use OpenWhispr, Parakeet, Electron, Kubernetes, Qdrant.",
      ["OpenWhispr", "Parakeet", "Electron", "Kubernetes", "Qdrant"],
    ],
    // Two entries in place of one spoken word.
    ["check the installed websites", "Check the Slack, Jira websites.", ["Slack", "Jira"]],
    [
      "we should deploy this soon",
      "We should deploy this soon.\n1. OpenWhispr\n2. Parakeet\n3. Electron",
      ["OpenWhispr", "Parakeet", "Electron"],
    ],
  ]) {
    assert.throws(
      () =>
        assertValidCleanupOutput(leakedRaw, leakedOutput, {
          dictionaryLists: [list],
        }),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
      },
      leakedOutput
    );
  }
});

test("cleanup allows legitimate consecutive dictionary terms, phonetic repairs, and stays fast on long inputs", async () => {
  const { assertValidCleanupOutput } = await import("../../src/utils/cleanupOutput.ts");

  for (const [raw, output, list] of [
    [
      "we support gcp, sota, and soc2 in production",
      "We support GCP, SOTA, and SOC2 in production.",
      ["GCP", "SOTA", "SOC2"],
    ],
    [
      "we use open whisper, parakeet, and electron",
      "We use OpenWhispr, Parakeet, and Electron.",
      ["OpenWhispr", "Parakeet", "Electron"],
    ],
    [
      "open whisper is fast and parakeet runs locally",
      "OpenWhispr is fast. Parakeet runs locally.",
      ["OpenWhispr", "Parakeet"],
    ],
    // Multiple adjacent 1-for-1 phonetic / verbalized dictionary repairs must NEVER be rejected.
    [
      "please invite ana beyorn cheedy and dimitry to the meeting",
      "Please invite Anna, Björn, Chidi, and Dmitri to the meeting.",
      ["Anna", "Björn", "Chidi", "Dmitri"],
    ],
    [
      "we should compare q three, q four results",
      "We should compare Q3, Q4 results.",
      ["Q3", "Q4"],
    ],
    [
      "we use node dot js, next dot js in production",
      "We use Node.js, Next.js in production.",
      ["Node.js", "Next.js"],
    ],
    // Single phonetic/acronym/CJK-homophone STT repair inside a consecutive dictionary list.
    [
      "we deploy to gcb, aws, and azure",
      "We deploy to GCP, AWS, and Azure.",
      ["GCP", "AWS", "Azure"],
    ],
    [
      "we use cloud, cursor, and vercel",
      "We use Claude, Cursor, and Vercel.",
      ["Claude", "Cursor", "Vercel"],
    ],
    [
      "we deploy with docker, engine x, and kubernetes",
      "We deploy with Docker, Nginx, and Kubernetes.",
      ["Docker", "Nginx", "Kubernetes"],
    ],
    ["我们使用阿里运、腾讯", "我们使用阿里云、腾讯。", ["阿里云", "腾讯"]],
    // Diacritics, German ß, CJK substrings.
    ["send my cafe, resume, and notes", "Send my Café, Résumé, and notes.", ["Café", "Résumé"]],
    ["visit Friedrich Strasse, Zurich", "Visit Friedrich Straße, Zürich.", ["Straße", "Zürich"]],
    ["使用超微处理器和英伟达显卡", "使用超微、英伟达显卡。", ["超微", "英伟达"]],
    ["I write C plus plus, C sharp, and Rust", "I write C++, C#, and Rust.", ["C++", "C#", "Rust"]],
    ["STRAẞE, MAẞE", "Straße, Maße", ["Straße", "Maße"]],
    // Multi-word dictionary entry must not match across sentence boundaries.
    ["leave it open. saw, code it", "Leave it open. Source, code it.", ["Open Source", "Code"]],
    // Known limit: entries swapped in word for word read the same as a phonetic repair.
    [
      "check the open or installed websites",
      "Check the OpenWhispr, Parakeet, Qdrant websites.",
      ["OpenWhispr", "Parakeet", "Qdrant"],
    ],
    // A spoken numbered list of dictionary terms.
    ["the steps are one ana two beyorn", "The steps are:\n1. Anna\n2. Björn", ["Anna", "Björn"]],
  ]) {
    assert.doesNotThrow(
      () => assertValidCleanupOutput(raw, output, { dictionaryLists: [list] }),
      output
    );
  }

  // Performance regression guards: long grounded lists AND pathological shared-prefix dictionaries.
  const dict200 = Array.from({ length: 200 }, (_, i) => `CustomTerm${String(i).padStart(3, "0")}`);
  const filler = Array.from({ length: 1800 }, (_, i) => `word${i}`).join(" ");
  const longRaw = `${filler} ${dict200.join(", ")}`;
  const longOutput = `${filler} ${dict200.join(", ")}.`;
  const startMs = performance.now();
  assert.doesNotThrow(() =>
    assertValidCleanupOutput(longRaw, longOutput, { dictionaryLists: [dict200] })
  );
  assert.ok(performance.now() - startMs < 500, "validation must stay linear on long inputs");

  const pathologicalDict = Array.from({ length: 5000 }, (_, i) => `a b ${i}`);
  const repeatedPrefix = Array.from({ length: 500 }, (_, i) => `a b item${i}`).join(" ");
  const pathStartMs = performance.now();
  assert.doesNotThrow(() =>
    assertValidCleanupOutput(repeatedPrefix, repeatedPrefix, {
      dictionaryLists: [pathologicalDict],
    })
  );
  assert.ok(
    performance.now() - pathStartMs < 500,
    "validation must stay fast on pathological shared-prefix dictionaries"
  );
});
