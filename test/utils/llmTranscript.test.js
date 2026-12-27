const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/llmTranscript.ts");

const t = (key, options) => {
  if (key === "notes.speaker.label") return `Speaker ${options.n}`;
  if (key === "notes.speaker.them") return "Them";
  if (key === "notes.speaker.you") return "You";
  return key;
};

const attendee = (email, displayName, self = false) => ({
  email,
  displayName,
  responseStatus: null,
  self,
});

test("mic segments carry the note owner's label", async () => {
  const { resolveLlmSpeakerLabel } = await load();
  assert.equal(
    resolveLlmSpeakerLabel({ source: "mic", text: "hi" }, {}, "Gabriel Stein", t),
    "Gabriel Stein"
  );
  assert.equal(
    resolveLlmSpeakerLabel(
      { source: "system", speaker: "you", text: "hi" },
      {},
      "Gabriel Stein",
      t
    ),
    "Gabriel Stein"
  );
});

test("manual speaker corrections override the microphone's assumed note owner", async () => {
  const { resolveLlmSpeakerLabel } = await load();
  for (const speaker of ["speaker_0", "you"]) {
    const segment = {
      source: "mic",
      speaker,
      speakerName: "Ravi Patel",
      speakerLocked: true,
      speakerStatus: "locked",
      speakerLockSource: "user",
      speakerIsPlaceholder: false,
      text: "I will send the proposal.",
    };
    assert.equal(
      resolveLlmSpeakerLabel(segment, { [speaker]: "Old name" }, "Casey", t),
      "Ravi Patel"
    );
  }
});

test("a renamed microphone cluster reaches note generation without per-segment names", async () => {
  const { buildLlmTranscript } = await load();
  const segment = {
    source: "mic",
    speaker: "speaker_0",
    timestamp: 123,
    speakerStatus: "confirmed",
    speakerIsPlaceholder: false,
    speakerLocked: false,
    text: "I will send the proposal.",
  };
  assert.equal(
    buildLlmTranscript([segment], { speaker_0: "Ravi Patel" }, "Casey", t),
    "Ravi Patel: I will send the proposal."
  );
  assert.equal(
    buildLlmTranscript([segment], {}, "Casey", t),
    "Speaker 1: I will send the proposal."
  );
  assert.equal(
    buildLlmTranscript([segment], { speaker_0: " you " }, "Casey", t),
    "Casey: I will send the proposal."
  );
});

test("an in-person meeting's diarized mic clusters keep their speaker numbers", async () => {
  const { buildLlmTranscript, resolveLlmSpeakerLabel } = await load();
  const segments = [
    { source: "mic", speaker: "speaker_0", text: "Can you send the proposal?" },
    { source: "mic", speaker: "speaker_1", text: "I will send it today." },
    { source: "mic", speaker: "you", text: "Thanks." },
    { source: "mic", text: "Before diarization." },
  ];
  assert.equal(
    buildLlmTranscript(segments, {}, "Casey", t),
    [
      "Speaker 1: Can you send the proposal?",
      "Speaker 2: I will send it today.",
      "Casey: Thanks.",
      "Casey: Before diarization.",
    ].join("\n")
  );
  assert.equal(
    resolveLlmSpeakerLabel(segments[1], { speaker_1: "Ravi Patel" }, "Casey", t),
    "Ravi Patel"
  );
});

test("system segments resolve name → mapping → Speaker N → Them", async () => {
  const { resolveLlmSpeakerLabel } = await load();
  const locked = {
    source: "system",
    speaker: "speaker_0",
    speakerName: "Michael",
    speakerLocked: true,
    text: "hi",
  };
  assert.equal(resolveLlmSpeakerLabel(locked, { speaker_0: "Wrong" }, "You", t), "Michael");
  assert.equal(
    resolveLlmSpeakerLabel(
      { source: "system", speaker: "speaker_1", text: "hi" },
      { speaker_1: "Sean" },
      "You",
      t
    ),
    "Sean"
  );
  assert.equal(
    resolveLlmSpeakerLabel({ source: "system", speaker: "speaker_2", text: "hi" }, {}, "You", t),
    "Speaker 3"
  );
  assert.equal(resolveLlmSpeakerLabel({ source: "system", text: "hi" }, {}, "You", t), "Them");
});

test("buildLlmTranscript prefixes every line with the resolved label", async () => {
  const { buildLlmTranscript } = await load();
  const segments = [
    { source: "mic", text: "Morning everyone" },
    { source: "system", speaker: "speaker_0", text: "Morning" },
  ];
  assert.equal(
    buildLlmTranscript(segments, { speaker_0: "Michael" }, "Gabriel", t),
    "Gabriel: Morning everyone\nMichael: Morning"
  );
});

test("buildMeetingContext names the owner and invited participants", async () => {
  const { buildMeetingContext } = await load();
  const identity = {
    selfName: "Gabriel Stein",
    selfEmail: "gabe@openwhispr.com",
    participants: [
      attendee("gabe@openwhispr.com", "Gabriel Stein", true),
      attendee("michael@acme.com", "Michael Chen"),
      attendee("sean@acme.com", null),
    ],
  };
  assert.equal(
    buildMeetingContext(identity, "Gabriel Stein"),
    [
      "## Meeting Context",
      'The note taker ("Gabriel Stein" in the transcript) is Gabriel Stein <gabe@openwhispr.com>.',
      "Invited participants: Michael Chen <michael@acme.com>, sean@acme.com.",
    ].join("\n")
  );
});

test("buildMeetingContext omits what it does not know", async () => {
  const { buildMeetingContext } = await load();
  assert.equal(
    buildMeetingContext({ selfName: null, selfEmail: null, participants: [] }, "You"),
    ""
  );
  assert.equal(
    buildMeetingContext(
      { selfName: null, selfEmail: null, participants: [attendee("a@b.com", "Ada")] },
      "You"
    ),
    "## Meeting Context\nInvited participants: Ada <a@b.com>."
  );
});

test("collectKnownPeople merges owner, participants, mappings, and named segments", async () => {
  const { collectKnownPeople } = await load();
  const people = collectKnownPeople(
    {
      selfName: "Gabriel Stein",
      selfEmail: "gabe@openwhispr.com",
      participants: [
        attendee("gabe@openwhispr.com", "Gabriel Stein", true),
        attendee("michael@acme.com", "Michael Chen"),
        attendee("sean@acme.com", null),
      ],
    },
    { speaker_0: "Michael Chen", speaker_1: "Priya" },
    [{ source: "system", speaker: "speaker_2", speakerName: "Ada", text: "hi" }]
  );
  assert.deepEqual(people, [
    { name: "Gabriel Stein", email: "gabe@openwhispr.com" },
    { name: "Michael Chen", email: "michael@acme.com" },
    { name: "sean", email: "sean@acme.com" },
    { name: "Priya", email: null },
    { name: "Ada", email: null },
  ]);
});

test("collectKnownPeople keeps same-name attendees with different email identities", async () => {
  const { collectKnownPeople } = await load();
  const participants = [
    attendee("alex.design@example.test", "Alex Morgan"),
    attendee("alex.engineering@example.test", "Alex Morgan"),
    attendee("ALEX.DESIGN@example.test", "Alex Morgan"),
  ];
  const people = collectKnownPeople(
    { selfName: "Casey", selfEmail: "casey@example.test", participants },
    { speaker_0: "Alex Morgan" },
    [{ source: "system", speakerName: "Alex Morgan", text: "I will send the proposal." }]
  );
  assert.deepEqual(people, [
    { name: "Casey", email: "casey@example.test" },
    { name: "Alex Morgan", email: "alex.design@example.test" },
    { name: "Alex Morgan", email: "alex.engineering@example.test" },
  ]);
});

test("first-name owners resolve to a unique attendee while explicit short labels retain their identity", async () => {
  const { collectKnownPeople } = await load();
  const { tagActionItemOwners } = await import("../../src/utils/mentionMarkdown.ts");
  const identity = {
    selfName: null,
    selfEmail: null,
    participants: [attendee("ravi@example.test", "Ravi Patel")],
  };
  const line = "- [ ] Send the proposal — Ravi";
  assert.equal(
    tagActionItemOwners(line, collectKnownPeople(identity, { speaker_0: "Ravi Patel" }, [])),
    "- [ ] Send the proposal — [@Ravi Patel](mention:ravi%40example.test)"
  );
  assert.equal(
    tagActionItemOwners(line, collectKnownPeople(identity, { speaker_0: " Ravi  Patel " }, [])),
    "- [ ] Send the proposal — [@Ravi Patel](mention:ravi%40example.test)"
  );
  // A name-only label is not evidence that it belongs to the similarly named invitee.
  assert.equal(
    tagActionItemOwners(line, collectKnownPeople(identity, { speaker_0: "Ravi" }, [])),
    "- [ ] Send the proposal — [@Ravi](mention:Ravi)"
  );
});

test("an owner without an email stays distinct from a same-name invitee", async () => {
  const { collectKnownPeople } = await load();
  const { tagActionItemOwners } = await import("../../src/utils/mentionMarkdown.ts");
  const people = collectKnownPeople(
    {
      selfName: "Alex Morgan",
      selfEmail: null,
      participants: [attendee("alex.other@example.test", "Alex Morgan")],
    },
    {},
    []
  );
  assert.deepEqual(people, [
    { name: "Alex Morgan", email: null },
    { name: "Alex Morgan", email: "alex.other@example.test" },
  ]);
  const line = "- [ ] Send the proposal — Alex Morgan";
  assert.equal(tagActionItemOwners(line, people), line);
});

test("a You saved in another UI language still labels the note owner", async () => {
  const { resolveLlmSpeakerLabel } = await load();
  const german = (key, options) => (key === "notes.speaker.you" ? "Du" : t(key, options));
  const segment = { source: "mic", speaker: "speaker_0", text: "hi" };
  assert.equal(resolveLlmSpeakerLabel(segment, { speaker_0: "You" }, "Casey", german), "Casey");
  assert.equal(resolveLlmSpeakerLabel(segment, { speaker_0: "Du" }, "Casey", german), "Casey");
});

test("a previous recorder's self mapping cannot rename a later recorder", async () => {
  const { buildLlmTranscript } = await load();
  const segments = [
    { source: "mic", speaker: "you", text: "old" },
    { source: "mic", speaker: "you", recorderName: "Bob", text: "new" },
  ];
  assert.equal(buildLlmTranscript(segments, { you: "Alice" }, "Alice", t), "Alice: old\nBob: new");
});

test("local self mappings name the viewer while stored self corrections name their recorder", async () => {
  const { buildLlmTranscript } = await load();
  const segments = [
    { source: "mic", speaker: "speaker_0", text: "viewer" },
    {
      source: "mic",
      speaker: "speaker_1",
      speakerName: "You",
      speakerLocked: true,
      text: "original",
    },
    {
      source: "mic",
      speaker: "you",
      recorderName: "Later Recorder",
      speakerName: "You",
      text: "later",
    },
    {
      source: "mic",
      speaker: "speaker_2",
      speakerName: "Corrected",
      speakerLocked: true,
      text: "fixed",
    },
  ];
  for (const selfName of ["You", "Du"]) {
    const german = (key, options) => (key === "notes.speaker.you" ? "Du" : t(key, options));
    assert.equal(
      buildLlmTranscript(
        segments,
        { speaker_0: selfName, speaker_1: selfName, speaker_2: selfName, you: selfName },
        "Original Recorder",
        german,
        "Bob Viewer"
      ),
      "Bob Viewer: viewer\nOriginal Recorder: original\nLater Recorder: later\nCorrected: fixed"
    );
  }
});

test("buildLlmTranscript with coalesceTurns merges consecutive same-speaker monologue segments without merging distinct clusters", async () => {
  const { buildLlmTranscript } = await load();
  const segments = [
    { source: "mic", speaker: "you", text: "Morning everyone." },
    { source: "mic", speaker: "you", text: "  Let's walk through Q3 goals.  " },
    { source: "mic", speaker: "you", text: "   " },
    { source: "system", speaker: "speaker_0", text: "Sounds good." },
    { source: "system", speaker: "speaker_0", text: "I have the metrics ready." },
    // Distinct cluster sharing the same display name must remain its own turn.
    { source: "system", speaker: "speaker_1", text: "And I have the design deck." },
  ];
  assert.equal(
    buildLlmTranscript(
      segments,
      { speaker_0: "Alex", speaker_1: "Alex" },
      "Gabriel Stein",
      t,
      "Gabriel Stein",
      { coalesceTurns: true }
    ),
    [
      "Gabriel Stein: Morning everyone. Let's walk through Q3 goals.",
      "Alex: Sounds good. I have the metrics ready.",
      "Alex: And I have the design deck.",
    ].join("\n")
  );
});
