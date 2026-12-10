const test = require("node:test");
const assert = require("node:assert/strict");

const {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
  transcriptEchoesSystem,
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

test("transcriptEchoesSystem matches a mic line only when nearly all of it is in the system text", () => {
  const remote = "Okay, so we should ship the pricing page on Friday then";
  assert.equal(transcriptEchoesSystem("we should ship the pricing page on friday", remote), true);
  assert.equal(
    transcriptEchoesSystem("we should ship the pricing page on friday", `Right. ${remote}`),
    true
  );
  // One misheard word in a bleed transcript still matches.
  assert.equal(transcriptEchoesSystem("we should chip the pricing page on friday", remote), true);
});

test("transcriptEchoesSystem keeps the user's own replies", () => {
  // Short system finals are substrings of ordinary words.
  assert.equal(transcriptEchoesSystem("I look forward to it", "Ok."), false);
  assert.equal(transcriptEchoesSystem("we can do that tomorrow", "A"), false);
  assert.equal(transcriptEchoesSystem("I do not know about that", "No."), false);
  // Shared words are not an echo.
  assert.equal(
    transcriptEchoesSystem(
      "I think we could ship the docs page on Monday instead",
      "we should ship the pricing page on friday"
    ),
    false
  );
  assert.equal(transcriptEchoesSystem("yes totally", "yes totally agreed with that"), false);
  // Scattered stopwords across merged system turns must never drop headphone replies.
  const mergedRemote =
    "I think we should probably wait until next week because the team needs to do that migration first and make sure everything is working";
  assert.equal(transcriptEchoesSystem("I think that is right", mergedRemote), false);
  assert.equal(transcriptEchoesSystem("We should do that", mergedRemote), false);
  assert.equal(transcriptEchoesSystem("Yeah I think we should", mergedRemote), false);
});

test("transcriptsOverlap and transcriptsLooselyOverlap preserve CJK containment and chunk-boundary trailing prefixes", () => {
  assert.equal(transcriptsOverlap("我们今天下午三点开会讨论发布计划", "今天下午三点开会"), true);
  assert.equal(
    transcriptsLooselyOverlap("我们今天下午三点开会讨论发布计划", "今天下午三点开会"),
    true
  );
  assert.equal(transcriptsLooselyOverlap("we need to deploy the gateway", "we need to depl"), true);
});

test("transcriptsOverlap and transcriptsLooselyOverlap handle Lao, Khmer, Myanmar, and Tibetan no-space scripts", () => {
  const cases = [
    ["Lao", "ສະບາຍດີທຸກຄົນໃນມື້ນີ້", "ສະບາຍດີທຸກຄົນ"],
    ["Khmer", "សួស្តីអ្នកទាំងអស់គ្នាថ្ងៃនេះ", "សួស្តីអ្នកទាំង"],
    ["Myanmar", "မင်္ဂလာပါဒီနေ့အစည်းအဝေး", "မင်္ဂလာပါဒီနေ့"],
    ["Tibetan", "བཀྲ་ཤིས་བདེ་ལེགས་ཞུ་རྒྱུ་ཡིན", "བཀྲ་ཤིས་བདེ་ལེགས"],
  ];
  for (const [label, full, part] of cases) {
    assert.equal(transcriptsOverlap(full, part), true, `${label} transcriptsOverlap`);
    assert.equal(transcriptsLooselyOverlap(full, part), true, `${label} transcriptsLooselyOverlap`);
  }
});
