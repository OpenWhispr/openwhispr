const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createLivePreviewCleaner,
  splitOverflowPrefix,
  isStandaloneFormattingCommand,
  formatSpokenPreviewTail,
} = require("../../src/helpers/livePreviewCleaner");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("polishes committed pauses in place, updates settledLength, and keeps active speech shimmering", async () => {
  const updates = [];
  const calls = [];
  const cleaner = createLivePreviewCleaner({
    cleanText: async (input) => {
      calls.push(input);
      if (input.includes("actually scratch that")) {
        return { text: "Elena stood by the window, staring out at the gray barn." };
      }
      return { text: "Elena stood by the window, staring out at the red barn." };
    },
    onUpdate: (state) => updates.push(state),
  });

  // Live active speech before pause gets instant spoken-punctuation display
  // while staying in the active zone (settledLength === 0) until 2B polishes it.
  cleaner.setActiveText("Elena stood by the window comma staring out at the red barn period");
  assert.deepEqual(updates.at(-1), {
    text: "Elena stood by the window, staring out at the red barn.",
    settledLength: 0,
    cleaning: false,
  });

  // Natural pause triggers cleanup with raw text; while cleaning, cleaning === true.
  cleaner.commitSegment("Elena stood by the window comma staring out at the red barn period");
  assert.equal(updates.at(-1).cleaning, true);

  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0],
    "Elena stood by the window comma staring out at the red barn period",
    "2B model still receives the exact raw words"
  );
  assert.deepEqual(updates.at(-1), {
    text: "Elena stood by the window, staring out at the red barn.",
    settledLength: "Elena stood by the window, staring out at the red barn.".length,
    cleaning: false,
  });

  // New spoken sentence streams after the settled prefix without disturbing it.
  cleaner.setActiveText("actually scratch that make it gray");
  const mid = updates.at(-1);
  assert.equal(
    mid.text,
    "Elena stood by the window, staring out at the red barn. Actually scratch that make it gray"
  );
  assert.equal(
    mid.text.slice(0, mid.settledLength),
    "Elena stood by the window, staring out at the red barn. "
  );
  assert.equal(mid.text.slice(mid.settledLength), "Actually scratch that make it gray");

  // Second pause rewrites the earlier sentence cleanly across pauses.
  cleaner.commitSegment("actually scratch that make it gray");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1],
    "Elena stood by the window, staring out at the red barn. actually scratch that make it gray"
  );
  assert.deepEqual(updates.at(-1), {
    text: "Elena stood by the window, staring out at the gray barn.",
    settledLength: "Elena stood by the window, staring out at the gray barn.".length,
    cleaning: false,
  });
});

test("holds standalone formatting commands like 'New paragraph.' until the next spoken sentence commits", async () => {
  assert.equal(isStandaloneFormattingCommand("New paragraph."), true);
  assert.equal(isStandaloneFormattingCommand("new line"), true);
  assert.equal(isStandaloneFormattingCommand("New paragraph. Hours passed."), false);

  const calls = [];
  const cleaner = createLivePreviewCleaner({
    cleanText: async (input) => {
      calls.push(input);
      if (input.includes("New paragraph.")) {
        return { text: "The door clicked shut.\n\nHours passed." };
      }
      return { text: "The door clicked shut." };
    },
  });

  cleaner.commitSegment("The door clicked shut period");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);

  // Pausing on bare "New paragraph." renders an immediate blank paragraph line
  // instead of showing the literal words "New paragraph.", while holding the
  // raw command until the next sentence commits so 2B preserves \n\n.
  cleaner.commitSegment("New paragraph.");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(cleaner.getDisplayState().text, "The door clicked shut.\n\n");

  // Next spoken utterance commits both together and yields the paragraph break.
  cleaner.commitSegment("Hours passed period");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);
  assert.equal(calls[1], "The door clicked shut. New paragraph. Hours passed period");
  assert.equal(cleaner.getDisplayState().text, "The door clicked shut.\n\nHours passed.");
});

test("formatSpokenPreviewTail converts dictated punctuation and paragraphs live while sparing literal English words", () => {
  assert.equal(
    formatSpokenPreviewTail("Chapter one. New paragraph. The rain fell comma turning mud period"),
    "Chapter one.\n\nThe rain fell, turning mud."
  );
  assert.equal(
    formatSpokenPreviewTail("She whispered open quote are you sure question mark close quote"),
    'She whispered "are you sure?"'
  );
  assert.equal(
    formatSpokenPreviewTail("Here are three rules colon wait exclamation point"),
    "Here are three rules: wait!"
  );
  // Literal prose uses must stay untouched.
  assert.equal(
    formatSpokenPreviewTail("Over a period of time we launched a new line of products"),
    "Over a period of time we launched a new line of products"
  );
  assert.equal(
    formatSpokenPreviewTail("Please add a comma after the trial period"),
    "Please add a comma after the trial period"
  );
  // Trailing paragraph break stays visible when a settled prefix already exists.
  assert.equal(formatSpokenPreviewTail("New paragraph.", { hasSettledPrefix: true }), "\n\n");
});

test("coalesces rapid pauses while an LLM pass is in flight and aborts cleanly on reset", async () => {
  const first = deferred();
  const second = deferred();
  const signals = [];
  const calls = [];

  const cleaner = createLivePreviewCleaner({
    cleanText: async (input, { signal }) => {
      calls.push(input);
      signals.push(signal);
      return calls.length === 1 ? first.promise : second.promise;
    },
  });

  cleaner.commitSegment("First sentence");
  cleaner.commitSegment("Second sentence");
  cleaner.commitSegment("Third sentence");
  assert.equal(calls.length, 1, "at most one cleanup call in flight at a time");

  first.resolve({ text: "First sentence." });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2, "queued pauses coalesce into one follow-up call");
  assert.equal(calls[1], "First sentence. Second sentence Third sentence");

  // Reset/stop immediately aborts the in-flight second pass and ignores late output.
  cleaner.reset();
  assert.equal(signals[1].aborted, true);
  second.resolve({ text: "stale output" });
  await new Promise((r) => setImmediate(r));
  assert.equal(cleaner.getDisplayState().text, "");
});

test("freezes older paragraphs and long-paragraph sentences once window exceeds maxWindowWords", () => {
  const para1 = "One two three four five six seven eight nine ten.";
  const para2 =
    "Eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.";
  const para3 = "Twentyone twentytwo twentythree twentyfour twentyfive twentysix.";

  const splitPara = splitOverflowPrefix(`${para1}\n\n${para2}\n\n${para3}`, {
    maxWindowWords: 20,
    keepWindowWords: 10,
  });
  assert.equal(splitPara.paragraphBreak, true);
  assert.equal(splitPara.frozenChunk, para1);
  assert.equal(splitPara.remainder, `${para2}\n\n${para3}`);

  const singlePara =
    "Sentence one has five words. Sentence two has five words. Sentence three has five words. Sentence four has five words.";
  const splitSent = splitOverflowPrefix(singlePara, {
    maxWindowWords: 15,
    keepWindowWords: 8,
  });
  assert.equal(splitSent.paragraphBreak, false);
  assert.equal(splitSent.frozenChunk, "Sentence one has five words. Sentence two has five words.");
  assert.equal(splitSent.remainder, "Sentence three has five words. Sentence four has five words.");
});

test("skips cleanly when local model is busy, preserves raw text on validator warning, and stops on policy refusal", async () => {
  let busy = true;
  const calls = [];
  const cleaner = createLivePreviewCleaner({
    isBusy: () => busy,
    cleanText: async (input) => {
      calls.push(input);
      if (calls.length === 1) {
        return { text: input, warning: "validator rejected" };
      }
      throw Object.assign(new Error("blocked"), { code: "DEVICE_POLICY_BLOCKED" });
    },
  });

  cleaner.commitSegment("First pause while busy");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 0);
  assert.equal(cleaner.getDisplayState().text, "First pause while busy");

  // Once idle, next pause cleans both queued utterances; validator warning keeps raw text safely.
  busy = false;
  cleaner.commitSegment("second pause");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(cleaner.getDisplayState().text, "First pause while busy second pause");

  // Policy block disables further cleanup calls without losing raw preview words.
  cleaner.commitSegment("third pause");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);

  cleaner.commitSegment("fourth pause");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2, "disabled cleaner makes no further LLM calls");
  assert.equal(
    cleaner.getDisplayState().text,
    "First pause while busy second pause third pause fourth pause"
  );
});
