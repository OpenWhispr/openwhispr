const test = require("node:test");
const assert = require("node:assert/strict");

const {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
} = require("../../src/helpers/transcriptText");

test("transcriptsOverlap matches near-duplicate meeting transcripts", () => {
  assert.equal(
    transcriptsOverlap(
      "a distribution mechanism? Is it a future product? Is it one of N ways people are",
      "mechanism as a future product? Is it one of the ways we are going to interact wi"
    ),
    true
  );

  assert.equal(
    transcriptsOverlap(
      "with the world? I feel like in search with every shift, you're able to do more w",
      "I feel like in search with every step you're able to do more."
    ),
    true
  );
});

test("transcriptsOverlap stays conservative for short generic fragments", () => {
  assert.equal(transcriptsOverlap("and you know we have", "you know, be a..."), false);
  assert.equal(transcriptsOverlap("Thank you.", "Thanks."), false);
});

test("transcriptsOverlap requires whole-word token boundaries and protects short replies", () => {
  // Substrings inside longer words must never match.
  assert.equal(transcriptsOverlap("no", "I know what you mean"), false);
  assert.equal(transcriptsOverlap("ok", "Take a look at the token"), false);
  assert.equal(transcriptsOverlap("hi", "This is which one I think"), false);
  assert.equal(transcriptsOverlap("so", "Also some person mentioned it"), false);
  assert.equal(transcriptsOverlap("sure", "We need to ensure quality"), false);
  assert.equal(transcriptsOverlap("right", "Alright let us move forward"), false);

  // Single short tokens (<= 4 chars) must not match inside longer sentences,
  // even when they appear as a standalone word.
  assert.equal(transcriptsOverlap("no", "There is no problem with that"), false);
  assert.equal(transcriptsOverlap("so", "So we should launch tomorrow"), false);
  assert.equal(transcriptsOverlap("sure", "Are you sure about that plan"), false);
  assert.equal(transcriptsOverlap("ok", "That sounds ok to me"), false);

  // Exact single-token match and multi-word whole-token phrases still match.
  assert.equal(transcriptsOverlap("No.", "no"), true);
  assert.equal(transcriptsOverlap("Sure!", "sure"), true);
  assert.equal(transcriptsOverlap("no way", "There is no way that works"), true);
  assert.equal(transcriptsOverlap("we should ship", "I think we should ship on Friday"), true);

  // Same protections apply to transcriptsLooselyOverlap.
  assert.equal(transcriptsLooselyOverlap("no", "I know what you mean"), false);
  assert.equal(transcriptsLooselyOverlap("right", "Alright let us move forward"), false);
  assert.equal(transcriptsLooselyOverlap("sure", "Are you sure about that plan"), false);
});

test("transcriptsLooselyOverlap catches chunk-boundary paraphrases without matching filler", () => {
  assert.equal(
    transcriptsLooselyOverlap(
      "or just information-seeking queries, will be agent-taken search, You'll be completing tasks, you'll have many threads running. Well, search exist",
      "The inquiry will be agent in search. You will be completing"
    ),
    true
  );

  assert.equal(
    transcriptsLooselyOverlap(
      "You'll be completing tasks, you'll have many threads running. Well, search exist in 10 years? Well, you know, you may... Or it just evolves into something else.",
      "I don't see that many threads running. So, it takes us 10 years? What?"
    ),
    true
  );

  assert.equal(transcriptsLooselyOverlap("and you know we have", "you know, be a..."), false);
});
