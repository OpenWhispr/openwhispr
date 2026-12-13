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
