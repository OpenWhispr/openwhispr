const test = require("node:test");
const assert = require("node:assert/strict");
const load = () => import("../../src/services/voice/voiceArithmetic.ts");

test("local voice computes exact whole numbers from speech and digit transcripts", async () => {
  const { voiceArithmeticReply, isStandaloneCalculation } = await load();
  for (const [question, expected] of [
    ["What is seven times eight?", 56],
    ["What's twenty-three plus eleven, please?", 34],
    ["12 × 4", 48],
    ["What is 17 times 23?", 391],
    ["What is 2 minus 3?", "minus 1"],
    ["How much is ninety divided by fifteen?", 6],
    ["What's 734 minus 167?", 567],
    ["What is 91 times 29?", 2639],
    ["What is 99 plus 88?", 187],
    ["What is 144 divided by 12?", 12],
    ["What's thirty six times thirteen?", 468],
    ["What is 129 plus 438?", 567],
    ["Calculate 25−25.", 0],
    ["Zero multiplied by one.", 0],
    ["12 / 4", 3],
    ["What is 2-3?", "minus 1"],
    ["Ninety-nine ÷ THREE", 33],
  ]) {
    assert.equal(isStandaloneCalculation(question), true, question);
    assert.equal(voiceArithmeticReply(question), `The answer is ${expected}.`, question);
  }
});

test("a misheard operand after a number asks for clarification without guessing", async () => {
  const { unclearVoiceOperand } = await load();
  const previous = "The answer is 56.";
  for (const text of ["Now add a live into that number.", "Add a living to that number."]) {
    assert.equal(unclearVoiceOperand(text, previous), true);
    assert.equal(unclearVoiceOperand(text, "Room 56."), false);
    assert.equal(unclearVoiceOperand(text), false);
  }
  for (const text of [
    "Add a hundred to that number.",
    "Add a note to my calendar.",
    "Subtract a half from that number.",
  ])
    assert.equal(unclearVoiceOperand(text, previous), false);
});

test("numeric follow-ups require a preceding answer with a single value", async () => {
  const { voiceArithmeticReply, isStandaloneCalculation } = await load();
  const first = voiceArithmeticReply("How much is ninety divided by fifteen?");
  const next = "Now add eleven to that number.";
  assert.equal(isStandaloneCalculation(next), false);
  for (const previous of [undefined, "6", "Room 6.", "The answer is 6. Meet at 7."]) {
    assert.equal(voiceArithmeticReply(next, previous), undefined);
  }
  const sum = voiceArithmeticReply(next, first);
  assert.equal(voiceArithmeticReply("Add eleven to that result.", first), sum);
  assert.equal(sum, "The answer is 17.");
  const difference = voiceArithmeticReply("Subtract twenty-one from the result.", sum);
  assert.equal(difference, "The answer is minus 4.");
  assert.equal(voiceArithmeticReply("Add 5 to it.", difference), "The answer is 1.");
  assert.equal(voiceArithmeticReply("Add 5 to my notes.", sum), undefined);
});

test("leave contextual replies, dates, scores and lone number words untouched", async () => {
  const { voiceArithmeticReply, isStandaloneCalculation } = await load();
  for (const text of [
    "3-2.",
    "12/4",
    "Twenty-three.",
    "What is twenty-one?",
    "Find 5 times 8 in my notes.",
    "2 plus 3 and save it.",
    "2 + 3 * 4",
  ]) {
    assert.equal(isStandaloneCalculation(text), false, text);
    assert.equal(voiceArithmeticReply(text), undefined, text);
  }
});

test("leave fractions, decimal separators, division by zero and unsafe integers to the normal path", async () => {
  const { voiceArithmeticReply, isStandaloneCalculation } = await load();
  for (const text of [
    "What is 1 / 3?",
    "2.1 minus 0.1",
    "1,000 plus 2",
    "1.0000000000000001 plus 2",
    "Five divided by zero",
    "9007199254740992 minus 1",
    "9007199254740991 + 1",
    "123456789 * 987654321",
  ]) {
    assert.equal(isStandaloneCalculation(text), true, text);
    assert.equal(voiceArithmeticReply(text), undefined, text);
  }
});
