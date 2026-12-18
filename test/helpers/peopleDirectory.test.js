const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildPeople,
  lineKey,
  sortPeople,
  suggestionsFor,
} = require("../../src/helpers/peopleDirectory.js");
const { DAY_MS } = require("../../src/helpers/meetingRecordingTimeline.js");

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);

const voice = (...values) => {
  const vector = new Float32Array(8);
  values.forEach((value, index) => {
    vector[index] = value;
  });
  return vector;
};

const TOMAS = voice(1, 0, 0);
const KIM = voice(0, 1, 0);
const STRANGER = voice(0.5, 0, Math.sqrt(0.75));

const weekly = {
  id: 1,
  title: "Weekly sync",
  created_at: "2026-12-10 09:00:00",
  participants: JSON.stringify([
    { email: "tomas@example.com", displayName: "Tomas Hiermann" },
    { email: "kim@example.com", displayName: "Kim" },
    { email: "olle@example.com", name: "Olle" },
    { email: "me@example.com", displayName: "Me", self: true },
  ]),
  transcript: JSON.stringify([
    { source: "mic", speaker: "you", timestamp: 0, text: "Morning all, shall we start" },
    { source: "system", speaker: "speaker_0", timestamp: 4, text: "Yes I posted the link" },
    { source: "system", speaker: "speaker_0", timestamp: 10, text: "Long answer about plans" },
    { source: "system", speaker: "speaker_0", timestamp: 20, text: "ok" },
    {
      source: "system",
      speaker: "speaker_0",
      timestamp: 30,
      text: "Already confirmed by me",
      speakerReviewed: true,
    },
    { source: "system", speaker: "speaker_1", timestamp: 40, text: "First unnamed line here" },
    { source: "system", speaker: "speaker_1", timestamp: 50, text: "Second unnamed line" },
    { source: "system", speaker: "speaker_1", timestamp: 60, text: "Third unnamed line" },
    {
      source: "system",
      speaker: "speaker_3",
      timestamp: 70,
      text: "Maybe Tomas talking",
      suggestedName: "Tomas Hiermann",
      suggestedProfileId: 7,
    },
    { source: "system", speaker: "speaker_2", timestamp: 80, text: "hm" },
  ]),
};

const notRecorded = {
  id: 2,
  title: "Planning",
  created_at: "2026-12-12 09:00:00",
  participants: JSON.stringify([{ email: "kim@example.com", displayName: "Kim" }]),
  transcript: JSON.stringify([
    { source: "system", speaker: "speaker_0", timestamp: T0 + 2 * DAY_MS, text: "hello there" },
  ]),
};

const neverRecorded = {
  id: 3,
  title: "Calendar only",
  created_at: "2026-12-13 09:00:00",
  participants: JSON.stringify([{ email: "zed@example.com", displayName: "Zed" }]),
  transcript: null,
};

const manifest = {
  id: "rec1",
  noteId: 1,
  createdAt: T0,
  startMs: T0,
  lineRanges: {
    "system|4.00": 9,
    "system|10.00": 18,
    "system|20.00": 20.5,
    "system|30.00": 35,
    "system|40.00": 45,
    "system|50.00": 51,
    "system|60.00": 66,
    "system|70.00": 74,
    "system|80.00": 80.4,
  },
  tracks: {
    system: { firstSampleAt: T0, gaps: [], durationMs: 120000 },
    mic: { firstSampleAt: T0, gaps: [], durationMs: 120000 },
  },
};

const profiles = [
  {
    id: 7,
    display_name: "Tomas Hiermann",
    email: "tomas@example.com",
    is_self: 0,
    voice: TOMAS,
    clipEmbeddings: [],
  },
];
const states = new Map([
  [7, { state: "learning", clipCount: 0, clipMeetingCount: 0, review: null }],
]);
const mappingsByNote = new Map([
  [1, new Map([["speaker_0", { profile_id: 7, display_name: "Tomas Hiermann" }]])],
]);
const manifestsByNote = new Map([[1, [manifest]]]);
const embeddingsByNote = new Map([
  [
    1,
    new Map([
      ["speaker_0", TOMAS],
      ["speaker_1", KIM],
      ["speaker_2", KIM],
      ["speaker_3", STRANGER],
    ]),
  ],
]);

const people = () =>
  sortPeople(
    buildPeople({
      profiles,
      states,
      notes: [weekly, notRecorded, neverRecorded],
      mappingsByNote,
      manifestsByNote,
      retentionDays: 30,
    })
  );

const context = (overrides = {}) => ({
  notes: [weekly, notRecorded, neverRecorded],
  mappingsByNote,
  manifestsByNote,
  embeddingsByNote,
  ...overrides,
});

test("people are voices and invitees of recorded meetings, You first", () => {
  const list = people();
  assert.deepEqual(
    list.map((person) => person.name),
    ["You", "Kim", "Olle", "Tomas Hiermann"]
  );
  const [you, kim, olle, tomas] = list;
  assert.equal(you.isSelf, true);
  assert.equal(you.meetingCount, 1);
  assert.equal(tomas.key, "p:7");
  assert.equal(tomas.state, "learning");
  assert.equal(tomas.clipCount, 0);
  assert.equal(tomas.meetingCount, 1);
  assert.equal(tomas.meetings[0].spoke, true);
  assert.equal(tomas.meetings[0].lines, 4);
  assert.equal(tomas.meetings[0].recordingExpiresAt, T0 + 30 * DAY_MS);
  assert.equal(kim.key, "e:kim@example.com");
  assert.equal(kim.state, "none");
  assert.equal(kim.meetingCount, 2);
  assert.equal(kim.meetings[0].noteId, 2);
  assert.equal(kim.meetings[0].spoke, false);
  assert.equal(kim.meetings[0].invited, true);
  assert.equal(kim.meetings[0].recordingExpiresAt, null);
  assert.equal(olle.meetingCount, 1);
  assert.ok(!list.some((person) => person.name === "Zed"));
});

test("an invitee and a voice with the same email are one person", () => {
  const list = people();
  assert.equal(list.filter((person) => person.email === "tomas@example.com").length, 1);
});

test("a known voice gets its unconfirmed lines, least certain first", () => {
  const tomas = people().find((person) => person.profileId === 7);
  const suggestions = suggestionsFor({ ...tomas, voice: TOMAS, clipEmbeddings: [] }, context());
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.line.timestamp),
    [70, 4, 10]
  );
  assert.equal(suggestions[0].kind, "line");
  assert.equal(suggestions[0].certaintyLabel, "unsure");
  assert.equal(suggestions[1].certaintyLabel, "strong");
  assert.equal(suggestions[1].durationMs, 5000);
  assert.equal(suggestions[1].appProfileId, 7);
  assert.equal(suggestions[1].recordingId, "rec1");
});

test("a line answered 'not this person' is not suggested again", () => {
  const tomas = people().find((person) => person.profileId === 7);
  const rejected = lineKey({ source: "system", timestamp: 4, text: "Yes I posted the link" });
  const suggestions = suggestionsFor(
    { ...tomas, voice: TOMAS },
    context({
      isRejected: (keys, noteId, { lineKey: key }) =>
        keys.includes("p:7") && noteId === 1 && key === rejected,
    })
  );
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.line.timestamp),
    [70, 10]
  );
});

test("lines that already became clips or were reviewed are left out", () => {
  const tomas = people().find((person) => person.profileId === 7);
  const reviewed = lineKey({ source: "system", timestamp: 10, text: "Long answer about plans" });
  const suggestions = suggestionsFor(
    { ...tomas, voice: TOMAS },
    context({
      reviewedKeys: () => new Set([reviewed]),
      hasClip: (noteId, recordingId, source, start) => start === T0 + 70000,
    })
  );
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.line.timestamp),
    [4]
  );
});

test("someone with no voice gets one sample per unnamed speaker of their meetings", () => {
  const kim = people().find((person) => person.email === "kim@example.com");
  const suggestions = suggestionsFor(kim, context());
  assert.equal(suggestions.length, 1);
  const [suggestion] = suggestions;
  assert.equal(suggestion.kind, "speaker");
  assert.equal(suggestion.speakerId, "speaker_1");
  assert.equal(suggestion.lineCount, 3);
  assert.equal(suggestion.line.timestamp, 60);
  assert.equal(suggestion.durationMs, 6000);
});

test("an unnamed speaker who sounds like someone else's known voice is not offered", () => {
  const kim = people().find((person) => person.email === "kim@example.com");
  const voices = [
    { key: kim.key, voice: { clipEmbeddings: [STRANGER], voice: null } },
    { key: "p:9", voice: { clipEmbeddings: [KIM], voice: null } },
  ];
  assert.deepEqual(suggestionsFor(kim, context({ voices })), []);
  const rejected = suggestionsFor(
    kim,
    context({
      voices,
      isRejected: (keys, noteId, { speakerId }) =>
        keys.includes("p:9") && speakerId === "speaker_1",
    })
  );
  assert.deepEqual(
    rejected.map((suggestion) => suggestion.speakerId),
    ["speaker_1"]
  );
  const sameVoice = suggestionsFor(
    { ...kim, clipEmbeddings: [KIM] },
    context({ voices: [{ key: "p:9", voice: { clipEmbeddings: [KIM], voice: null } }] })
  );
  assert.deepEqual(
    sameVoice.map((suggestion) => suggestion.speakerId),
    ["speaker_1"]
  );
});

test("a speaker answered 'not this person' is not offered again", () => {
  const kim = people().find((person) => person.email === "kim@example.com");
  const suggestions = suggestionsFor(
    kim,
    context({
      isRejected: (keys, noteId, { speakerId }) =>
        keys.includes("e:kim@example.com") && speakerId === "speaker_1",
    })
  );
  assert.deepEqual(suggestions, []);
});

test("a learned voice is offered unnamed speakers that sound like them, in any meeting", () => {
  const kim = people().find((person) => person.email === "kim@example.com");
  const suggestions = suggestionsFor({ ...kim, clipEmbeddings: [KIM] }, context());
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.speakerId),
    ["speaker_1"]
  );
  assert.ok(suggestions[0].certainty > 0.99);
});

test("You is offered the mic lines that are not reviewed yet, never a remote speaker", () => {
  const you = people().find((person) => person.isSelf);
  const suggestions = suggestionsFor(you, context());
  assert.deepEqual(
    suggestions.map((suggestion) => [suggestion.kind, suggestion.line.timestamp]),
    [["line", 0]]
  );
});
