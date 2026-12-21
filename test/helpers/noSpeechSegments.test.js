const test = require("node:test");
const assert = require("node:assert/strict");

const { dropNoSpeechSegments } = require("../../src/helpers/noSpeechSegments");

const speech = (text, extra = {}) => ({
  text,
  start: 0,
  end: 2,
  no_speech_prob: 0.02,
  avg_logprob: -0.21,
  ...extra,
});

const promptedTail = (extra = {}) =>
  speech(" S.", {
    start: 30,
    end: 30.2,
    no_speech_prob: 0.395,
    avg_logprob: -1.18,
    compression_ratio: 0.27,
    ...extra,
  });

const withTail = (tail) => ({ text: " Spoken. S.", segments: [speech(" Spoken."), tail] });

test("prompted trailing hallucination is dropped only when a prompt was sent", () => {
  const result = withTail(promptedTail());
  assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), "Spoken.");
  assert.equal(dropNoSpeechSegments(result, { hasPrompt: false }), result.text);
  assert.equal(dropNoSpeechSegments(result), result.text);
  assert.equal(dropNoSpeechSegments(result, null), result.text);
});

test("prompted tails before standard no-speech segments are dropped", () => {
  const result = {
    text: " Spoken. S. Noise.",
    segments: [
      speech(" Spoken."),
      promptedTail(),
      speech(" Noise.", { no_speech_prob: 0.9, avg_logprob: -1.2 }),
    ],
  };
  assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), "Spoken.");
});

test("only the final prompted tail is dropped", () => {
  const result = {
    text: " Spoken. S. S.",
    segments: [speech(" Spoken."), promptedTail(), promptedTail()],
  };
  assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), "Spoken. S.");
});

test("prompted tail thresholds require both scores and a short or sparse segment", () => {
  const cases = [
    [{ no_speech_prob: 0.3 }, false],
    [{ no_speech_prob: 0.31 }, true],
    [{ avg_logprob: -1.0 }, true],
    [{ avg_logprob: -0.99 }, false],
    [{ no_speech_prob: NaN }, false],
    [{ avg_logprob: Infinity }, false],
    [{ start: 0, end: 1, compression_ratio: undefined }, true],
    [{ start: 0, end: 1.01, compression_ratio: undefined }, false],
    [{ start: 0, end: 0.5, compression_ratio: 0.59 }, true],
    [{ start: 0, end: 0.5, compression_ratio: 0.6 }, false],
    [{ start: 0, end: 0.5, compression_ratio: 0.65 }, false],
    [{ start: 0, end: 0.5, compression_ratio: 0 }, false],
    [{ start: 0, end: 0.5, compression_ratio: NaN }, false],
    [{ start: 0, end: 1.5, compression_ratio: 0.27 }, false],
    [{ start: 0, end: 3, compression_ratio: 0.58 }, false],
    [{ start: 0, end: 0, compression_ratio: 0.27 }, false],
    [{ start: 1, end: 0, compression_ratio: 0.27 }, false],
    [{ start: NaN, end: 0.2, compression_ratio: 0.27 }, false],
    [{ start: undefined, end: 0.2, compression_ratio: 0.27 }, false],
    [{ start: 0, end: undefined, compression_ratio: 0.27 }, false],
    [{ start: undefined, end: undefined, compression_ratio: 0.27 }, true],
    [{ start: undefined, end: undefined, compression_ratio: 0.49 }, true],
    [{ start: undefined, end: undefined, compression_ratio: 0.5 }, false],
    [{ start: undefined, end: undefined, compression_ratio: 0 }, false],
    [{ start: undefined, end: undefined, compression_ratio: -0.2 }, false],
    [{ start: undefined, end: undefined, compression_ratio: NaN }, false],
    [{ start: undefined, end: undefined, compression_ratio: Infinity }, false],
    [{ start: undefined, end: undefined, compression_ratio: undefined }, false],
  ];
  for (const [extra, drops] of cases) {
    const result = withTail(promptedTail(extra));
    assert.equal(
      dropNoSpeechSegments(result, { hasPrompt: true }),
      drops ? "Spoken." : result.text
    );
  }
});

test("prompted tail rule leaves the last kept segment and interior segments alone", () => {
  const cases = [
    { text: " S.", segments: [promptedTail()] },
    {
      text: " Noise. S.",
      segments: [speech(" Noise.", { no_speech_prob: 0.9, avg_logprob: -1.2 }), promptedTail()],
      expected: "S.",
    },
    {
      text: " Spoken. S. More.",
      segments: [speech(" Spoken."), promptedTail(), speech(" More.")],
    },
  ];
  for (const result of cases) {
    assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), result.expected ?? result.text);
  }
});

test("prompted tail rule keeps confident, low no-speech and longer speech", () => {
  for (const tail of [
    promptedTail({ no_speech_prob: 0.45, avg_logprob: -0.35 }),
    promptedTail({ no_speech_prob: 0.1, avg_logprob: -1.6 }),
    promptedTail({ start: 0, end: 3, compression_ratio: 1.05, avg_logprob: -1.1 }),
  ]) {
    const result = withTail(tail);
    assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), result.text);
  }
});

test("prompted drops still require complete transcript alignment", () => {
  const result = withTail(promptedTail());
  result.text = " Spoken. Missing. S.";
  assert.equal(dropNoSpeechSegments(result, { hasPrompt: true }), result.text);
});

test("a trailing no-speech segment is dropped", () => {
  assert.equal(
    dropNoSpeechSegments({
      text: " Send the report to Dana by Friday. Thank you for watching!",
      segments: [
        speech(" Send the report to Dana by Friday."),
        speech(" Thank you for watching!", { no_speech_prob: 0.93, avg_logprob: -1.32 }),
      ],
    }),
    "Send the report to Dana by Friday."
  );
});

test("a leading no-speech segment is dropped", () => {
  assert.equal(
    dropNoSpeechSegments({
      text: " Sous-titres par la communauté. On se voit demain.",
      segments: [
        speech(" Sous-titres par la communauté.", { no_speech_prob: 0.81, avg_logprob: -1.05 }),
        speech(" On se voit demain."),
      ],
    }),
    "On se voit demain."
  );
});

test("quiet speech the decoder was confident in is kept", () => {
  // High no_speech_prob alone is not enough: Whisper keeps the segment when
  // avg_logprob is above the logprob threshold.
  const result = {
    text: " Remind me to call mom.",
    segments: [speech(" Remind me to call mom.", { no_speech_prob: 0.72, avg_logprob: -0.45 })],
  };
  assert.equal(dropNoSpeechSegments(result), result.text);
});

test("low confidence without a no-speech signal is kept", () => {
  const result = {
    text: " Kubernetes ingress annotations.",
    segments: [
      speech(" Kubernetes ingress annotations.", { no_speech_prob: 0.1, avg_logprob: -1.6 }),
    ],
  };
  assert.equal(dropNoSpeechSegments(result), result.text);
});

test("thresholds are Whisper's: no_speech_prob > 0.6 and avg_logprob <= -1.0", () => {
  const drops = (no_speech_prob, avg_logprob) =>
    dropNoSpeechSegments({
      text: " Kept. Maybe.",
      segments: [speech(" Kept."), speech(" Maybe.", { no_speech_prob, avg_logprob })],
    }) === "Kept.";
  assert.equal(drops(0.61, -1.0), true);
  assert.equal(drops(0.6, -1.5), false);
  assert.equal(drops(0.9, -0.99), false);
});

test("nothing dropped returns the provider's text unchanged", () => {
  const result = {
    text: " Hello world. Goodbye.",
    segments: [speech(" Hello world."), speech(" Goodbye.")],
  };
  assert.equal(dropNoSpeechSegments(result), result.text);
});

test("every segment dropped leaves an empty transcript", () => {
  assert.equal(
    dropNoSpeechSegments({
      text: " Thank you for watching!",
      segments: [speech(" Thank you for watching!", { no_speech_prob: 0.97, avg_logprob: -1.2 })],
    }),
    ""
  );
});

test("CJK segments rejoin without inserted spaces", () => {
  assert.equal(
    dropNoSpeechSegments({
      text: "明天开会。请订阅频道",
      segments: [
        speech("明天开会。"),
        speech("请订阅频道", { no_speech_prob: 0.88, avg_logprob: -1.4 }),
      ],
    }),
    "明天开会。"
  );
});

test("missing or unusable segments fall back to the provider's text", () => {
  assert.equal(dropNoSpeechSegments({ text: "plain json response" }), "plain json response");
  assert.equal(dropNoSpeechSegments({ text: "x", segments: [] }), "x");
  assert.equal(dropNoSpeechSegments({ text: "x", segments: "not-an-array" }), "x");
  // No scores on the segment: nothing to judge it by.
  assert.equal(
    dropNoSpeechSegments({ text: " Hi. Bye.", segments: [{ text: " Hi." }, { text: " Bye." }] }),
    " Hi. Bye."
  );
  assert.equal(dropNoSpeechSegments(null), undefined);
});

test("segments that don't cover the whole text are not used to rebuild it", () => {
  const result = {
    text: " First sentence. Second sentence. Thank you.",
    segments: [
      speech(" First sentence."),
      speech(" Thank you.", { no_speech_prob: 0.9, avg_logprob: -1.3 }),
    ],
  };
  assert.equal(dropNoSpeechSegments(result), result.text);
});

test("kept words and paragraphs retain the spacing from the provider transcript", () => {
  const noise = speech("Thanks!", { no_speech_prob: 0.93, avg_logprob: -1.32 });
  const result = {
    text: "Send the report today.\n\nNext item. Thanks!",
    segments: [speech("Send the report"), speech("today. Next item."), noise],
  };
  assert.equal(dropNoSpeechSegments(result), "Send the report today.\n\nNext item.");
});

test("interior and repeated no-speech spans are removed at their scored positions", () => {
  const noise = speech("more", { no_speech_prob: 0.93, avg_logprob: -1.32 });
  assert.equal(
    dropNoSpeechSegments({
      text: "more more more\n\n明天开会。",
      segments: [speech("more"), noise, noise, speech("明天"), speech("开会。")],
    }),
    "more\n\n明天开会。"
  );
});
