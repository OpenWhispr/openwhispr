const test = require("node:test");
const assert = require("node:assert/strict");

const {
  formatClean,
  formatTxt,
  formatSrt,
  formatJson,
  formatMd,
} = require("../../src/helpers/transcriptFormatter");
const { changeLanguage } = require("../../src/helpers/i18nMain");

test("TXT and Markdown exports include participant display names", () => {
  const note = {
    title: "Planning",
    created_at: "2026-01-01T00:00:00Z",
    participants: JSON.stringify([
      { displayName: "Ada Lovelace", email: "ada@example.com" },
      { displayName: "Grace Hopper", email: "grace@example.com" },
    ]),
  };

  assert.match(formatTxt(note, [], {}), /Participants: Ada Lovelace, Grace Hopper/);
  assert.match(formatMd(note, [], {}), /\*\*Participants:\*\* Ada Lovelace, Grace Hopper/);
});

test("participants without a display name fall back to their email", () => {
  const note = {
    title: "Planning",
    created_at: "2026-01-01T00:00:00Z",
    participants: JSON.stringify([
      { displayName: null, email: "guest@example.com" },
      { displayName: "Ada Lovelace", email: "ada@example.com" },
    ]),
  };

  assert.match(formatTxt(note, [], {}), /Participants: guest@example.com, Ada Lovelace/);
});

test("merged same-speaker SRT cues keep the first segment's start time", () => {
  const output = formatSrt(
    [
      { speaker: "speaker_0", timestamp: 0.25, text: "Opening sentence." },
      { speaker: "speaker_0", timestamp: 1.75, text: "Continuation." },
      { speaker: "speaker_1", timestamp: 4, text: "Reply." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,250 --> 00:00:04,000\n/);
});

test("same-speaker merging still uses the latest segment for the rolling gap", () => {
  const output = formatSrt(
    [
      { speaker: "speaker_0", timestamp: 0, text: "One." },
      { speaker: "speaker_0", timestamp: 1.5, text: "Two." },
      { speaker: "speaker_0", timestamp: 3, text: "Three." },
      { speaker: "speaker_1", timestamp: 6, text: "Reply." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:06,000\nSpeaker 1: One\. Two\. Three\./);
});

test("same-speaker segments at the merge threshold remain separate cues", () => {
  const output = formatSrt(
    [
      { speaker: "speaker_0", timestamp: 0, text: "First." },
      { speaker: "speaker_0", timestamp: 2, text: "Second." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:02,000\nSpeaker 1: First\./);
  assert.match(output, /\n2\n00:00:02,000 --> 00:00:05,000\nSpeaker 1: Second\./);
});

test("the final merged SRT cue ends relative to its last segment, not its first", () => {
  const output = formatSrt(
    [
      { speaker: "speaker_0", timestamp: 0, text: "One." },
      { speaker: "speaker_0", timestamp: 1.5, text: "Two." },
      { speaker: "speaker_0", timestamp: 3, text: "Three." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:06,000\nSpeaker 1: One\. Two\. Three\./);
});

test("SRT timestamps roll sub-second rounding into the next second", () => {
  const output = formatSrt(
    [{ speaker: "speaker_0", timestamp: 0.9995, text: "Near boundary." }],
    {}
  );

  assert.match(output, /^1\n00:00:01,000 --> 00:00:04,000\nSpeaker 1: Near boundary\./);
});

test("every cue in a multi-cue SRT rolls its own sub-second rounding", () => {
  const output = formatSrt(
    [
      { speaker: "speaker_0", timestamp: 0.9995, text: "Opening." },
      { speaker: "speaker_1", timestamp: 1.9995, text: "Reply." },
    ],
    {}
  );

  assert.doesNotMatch(output, /,\d{4}/);
  assert.match(output, /^1\n00:00:01,000 --> 00:00:02,000\nSpeaker 1: Opening\./);
  assert.match(output, /\n2\n00:00:02,000 --> 00:00:05,000\nSpeaker 2: Reply\./);
});

test("JSON duration reflects the last merged segment's timestamp", () => {
  const output = formatJson(
    { title: "Note", created_at: "2026-01-01T00:00:00Z" },
    [
      { speaker: "speaker_0", timestamp: 0, text: "One." },
      { speaker: "speaker_0", timestamp: 1.5, text: "Two." },
      { speaker: "speaker_0", timestamp: 3, text: "Three." },
    ],
    {}
  );

  assert.equal(JSON.parse(output).metadata.duration_seconds, 3);
});

test("SRT keeps measured cue boundaries across pauses and overlapping speech", () => {
  const output = formatSrt(
    [
      { timestamp: 0, endTimestamp: 0.25, text: "One." },
      { timestamp: 1.75, endTimestamp: 3.5, text: "Two." },
      { timestamp: 3, endTimestamp: 5, speaker: "speaker_0", text: "Three." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:00,250\nUnknown Speaker: One\./);
  assert.match(output, /\n2\n00:00:01,750 --> 00:00:03,500\nUnknown Speaker: Two\./);
  assert.match(output, /\n3\n00:00:03,000 --> 00:00:05,000\nSpeaker 1: Three\./);
});

test("JSON duration includes measured cue ends and trailing audio when known", () => {
  const segments = [
    { timestamp: 0, endTimestamp: 4, text: "First." },
    { timestamp: 8, endTimestamp: 26, text: "Last." },
  ];
  for (const [duration, expected] of [
    [null, 26],
    [24, 24],
    [32, 32],
  ]) {
    const note = { audio_duration_seconds: duration };
    const exported = JSON.parse(formatJson(note, segments, {}));
    assert.equal(exported.metadata.duration_seconds, expected);
  }
  const appended = [...segments, { timestamp: 40, source: "mic", text: "Live follow-up." }];
  const exported = JSON.parse(formatJson({ audio_duration_seconds: 32 }, appended, {}));
  assert.equal(exported.metadata.duration_seconds, 40);
});

test("consecutive speaker-less segments within 2s merge across SRT, TXT and Markdown exports", () => {
  const segments = [
    { timestamp: 0, text: "Hello world," },
    { timestamp: 1, text: "this is a test." },
    { timestamp: 5, text: "Later sentence." },
  ];

  // SRT cues from a fully speaker-less transcript (a timestamped upload)
  // carry bare text — an "Unknown Speaker:" prefix on every subtitle would
  // defeat the format's purpose.
  const srtOutput = formatSrt(segments, {});
  assert.match(srtOutput, /^1\n00:00:00,000 --> 00:00:05,000\nHello world, this is a test\./);
  assert.match(srtOutput, /\n2\n00:00:05,000 --> 00:00:08,000\nLater sentence\./);
  assert.doesNotMatch(srtOutput, /Unknown Speaker/);

  const txtOutput = formatTxt(
    { title: "Test Note", created_at: "2026-01-01T00:00:00Z" },
    segments,
    {}
  );
  assert.ok(txtOutput.includes("[00:00:00] Unknown Speaker:\nHello world, this is a test."));
  assert.ok(txtOutput.includes("[00:00:05] Unknown Speaker:\nLater sentence."));

  const mdOutput = formatMd(
    { title: "Test Note", created_at: "2026-01-01T00:00:00Z" },
    segments,
    {}
  );
  assert.ok(mdOutput.includes("**Unknown Speaker** `00:00:00`\nHello world, this is a test."));
  assert.ok(mdOutput.includes("**Unknown Speaker** `00:00:05`\nLater sentence."));
});

test("a single segment with speaker identity keeps the prefix on every SRT cue", () => {
  const output = formatSrt(
    [
      { timestamp: 0, text: "No identity here." },
      { speakerName: "Ada", timestamp: 5, text: "Named reply." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:05,000\nUnknown Speaker: No identity here\./);
  assert.match(output, /\n2\n00:00:05,000 --> 00:00:08,000\nAda: Named reply\./);
});

test("meeting segments identified only by source keep their SRT speaker labels", () => {
  const output = formatSrt(
    [
      { source: "mic", timestamp: 0, text: "Me talking." },
      { source: "system", timestamp: 5, text: "Them talking." },
    ],
    {}
  );

  assert.match(output, /^1\n00:00:00,000 --> 00:00:05,000\nYou: Me talking\./);
  assert.match(output, /\n2\n00:00:05,000 --> 00:00:08,000\nOthers: Them talking\./);
});

test("a manually named segment does not absorb the adjacent un-named one", () => {
  const segments = [
    {
      source: "mic",
      timestamp: 0,
      text: "Alice said this.",
      speakerName: "Alice",
      speakerIsPlaceholder: false,
    },
    { source: "mic", timestamp: 1, text: "And this is me talking." },
  ];

  const txtOutput = formatTxt(
    { title: "Test Note", created_at: "2026-01-01T00:00:00Z" },
    segments,
    {}
  );

  assert.ok(txtOutput.includes("[00:00:00] Alice:\nAlice said this."));
  assert.ok(txtOutput.includes("[00:00:01] You:\nAnd this is me talking."));
});

test("own-voice segments share one label whether or not diarization stamped them", (t) => {
  changeLanguage("de");
  t.after(() => changeLanguage("en"));

  const note = { title: "Standup", created_at: "2026-01-01T00:00:00Z" };
  const segments = [
    { source: "mic", speaker: "you", timestamp: 0, text: "Guten Morgen." },
    { source: "mic", timestamp: 3, text: "Noch etwas." },
    { source: "system", speaker: "speaker_0", timestamp: 8, text: "Hallo." },
  ];

  const txtOutput = formatTxt(note, segments, {});
  assert.ok(txtOutput.includes("[00:00:00] Du:\nGuten Morgen."));
  assert.ok(txtOutput.includes("[00:00:03] Du:\nNoch etwas."));
  assert.ok(!txtOutput.includes("You:"));
});

test("the JSON export counts both own-voice segment shapes as one speaker", (t) => {
  changeLanguage("de");
  t.after(() => changeLanguage("en"));

  const parsed = JSON.parse(
    formatJson(
      { title: "Standup", created_at: "2026-01-01T00:00:00Z" },
      [
        { source: "mic", speaker: "you", timestamp: 0, text: "Guten Morgen." },
        { source: "mic", timestamp: 3, text: "Noch etwas." },
        { source: "system", speaker: "speaker_0", timestamp: 8, text: "Hallo." },
      ],
      {}
    )
  );

  assert.deepEqual(parsed.speakers, ["Du", "Sprecher 1"]);
  assert.equal(parsed.metadata.speaker_count, 2);
});

test("diarized speaker numbers render in the UI language", (t) => {
  changeLanguage("de");
  t.after(() => changeLanguage("en"));

  const txtOutput = formatTxt(
    { title: "Standup", created_at: "2026-01-01T00:00:00Z" },
    [{ source: "system", speaker: "speaker_0", timestamp: 0, text: "Hallo." }],
    {}
  );

  assert.ok(txtOutput.includes("[00:00:00] Sprecher 1:\nHallo."));
  assert.ok(!txtOutput.includes("Speaker 1"));
});

test("segments with no speaker information get a localized unknown label", (t) => {
  changeLanguage("de");
  t.after(() => changeLanguage("en"));

  const txtOutput = formatTxt(
    { title: "Standup", created_at: "2026-01-01T00:00:00Z" },
    [{ timestamp: 0, text: "Hallo." }],
    {}
  );

  assert.ok(txtOutput.includes("[00:00:00] Unbekannter Sprecher:\nHallo."));
  assert.ok(!txtOutput.includes("Unknown Speaker"));
});

test("an explicit speaker mapping still overrides the own-voice label", () => {
  const txtOutput = formatTxt(
    { title: "Standup", created_at: "2026-01-01T00:00:00Z" },
    [{ source: "mic", speaker: "you", timestamp: 0, text: "Morning." }],
    { you: "Ada" }
  );

  assert.ok(txtOutput.includes("[00:00:00] Ada:\nMorning."));
});

test("epoch-millisecond segment timestamps export relative to the recording start", () => {
  const recordingStartMs = 1_754_310_000_000;
  const segments = [
    { speaker: "speaker_0", timestamp: recordingStartMs, text: "Opening." },
    { speaker: "speaker_1", timestamp: recordingStartMs + 477_000, text: "Closing." },
  ];
  const note = {
    title: "Meeting",
    created_at: "2026-08-04 13:02:00",
  };

  const mdOutput = formatMd(note, segments, {});
  assert.match(mdOutput, /`00:00:00`/);
  assert.match(mdOutput, /`00:07:57`/);
});

test("SQLite UTC note timestamps are parsed as UTC before local formatting", () => {
  const { parseNoteDate } = require("../../src/helpers/transcriptFormatter");
  const parsed = parseNoteDate("2026-08-04 13:02:00");

  assert.equal(parsed.toISOString(), "2026-08-04T13:02:00.000Z");
});

// An upload whose provider returned no segments stores its text untimed; a
// "[00:00:00] Unknown speaker" heading or a 3-second cue would be invented.
test("untimed upload text exports without invented times or speakers", () => {
  const note = {
    title: "Lecture",
    created_at: "2026-01-01T00:00:00Z",
    audio_duration_seconds: 125.4,
  };
  const segments = [{ text: "The whole lecture." }];

  const txt = formatTxt(note, segments, {});
  assert.ok(txt.endsWith("──────────────────────────────────\n\nThe whole lecture.\n"));
  assert.doesNotMatch(txt, /\[00:00:00\]/);

  const md = formatMd(note, segments, {});
  assert.ok(md.endsWith("---\n\nThe whole lecture.\n"));
  assert.doesNotMatch(md, /00:00:00|Unknown/);

  assert.equal(
    formatSrt(segments, {}, note),
    "1\n00:00:00,000 --> 00:02:05,400\nThe whole lecture.\n"
  );
  const json = JSON.parse(formatJson(note, segments, {}));
  assert.equal(json.metadata.duration_seconds, 125);
  assert.deepEqual(json.speakers, []);
  assert.equal(json.segments[0].speaker, null);
});

const recorderSegments = [
  { source: "mic", speaker: "you", timestamp: 0, text: "Morning." },
  { source: "system", speaker: "speaker_0", timestamp: 3, text: "Hi." },
  { source: "mic", timestamp: 6, text: "Unlabelled mic." },
  { source: "system", speakerName: "You", speaker: "speaker_1", timestamp: 9, text: "Named." },
];
const recorderNote = { title: "Standup", created_at: "2026-01-01T00:00:00Z" };

test("without a recorder label the recorder's lines read You, as before", () => {
  const txt = formatTxt(recorderNote, recorderSegments, {});

  assert.ok(txt.includes("[00:00:00] You:\nMorning."));
  assert.ok(txt.includes("[00:00:06] You:\nUnlabelled mic."));
  assert.ok(txt.includes("[00:00:09] You:\nNamed."));
  assert.equal(txt, formatTxt(recorderNote, recorderSegments, {}, {}));
});

test("a recorder label names the recorder's lines in every format", () => {
  const options = { recorderLabel: "Ada Lovelace" };

  const txt = formatTxt(recorderNote, recorderSegments, {}, options);
  assert.ok(txt.includes("[00:00:00] Ada Lovelace:\nMorning."));
  assert.ok(txt.includes("[00:00:03] Speaker 1:\nHi."));
  assert.ok(txt.includes("[00:00:06] Ada Lovelace:\nUnlabelled mic."));
  assert.ok(txt.includes("[00:00:09] Ada Lovelace:\nNamed."));
  assert.ok(!/\bYou\b/.test(txt));

  const md = formatMd(recorderNote, recorderSegments, {}, options);
  assert.match(md, /\*\*Ada Lovelace\*\* `00:00:00`\nMorning\./);
  assert.ok(!md.includes("**You**"));

  const srt = formatSrt(recorderSegments, {}, recorderNote, options);
  assert.match(srt, /Ada Lovelace: Morning\./);
  assert.ok(!srt.includes("You:"));

  const json = JSON.parse(formatJson(recorderNote, recorderSegments, {}, options));
  assert.deepEqual(json.speakers, ["Ada Lovelace", "Speaker 1"]);
  assert.equal(json.segments[0].speaker, "Ada Lovelace");
});

test("a localized You speaker name takes the recorder label", (t) => {
  changeLanguage("de");
  t.after(() => changeLanguage("en"));

  const txt = formatTxt(
    recorderNote,
    [{ source: "system", speakerName: "Du", speaker: "speaker_0", timestamp: 0, text: "Hallo." }],
    {},
    { recorderLabel: "Ada Lovelace" }
  );

  assert.ok(txt.includes("[00:00:00] Ada Lovelace:\nHallo."));
});

test("other speaker names and this device's You mapping keep their names", () => {
  const txt = formatTxt(
    recorderNote,
    [
      { source: "system", speakerName: "Grace", speaker: "speaker_0", timestamp: 0, text: "A." },
      { source: "system", speaker: "speaker_1", timestamp: 3, text: "B." },
    ],
    { speaker_1: "You" },
    { recorderLabel: "Ada Lovelace" }
  );

  assert.ok(txt.includes("[00:00:00] Grace:\nA."));
  assert.ok(txt.includes("[00:00:03] You:\nB."));
});

test("the export label fills legacy recorder names without replacing session names or local mappings", () => {
  const segments = [
    { source: "mic", speaker: "you", text: "Original." },
    { source: "mic", speaker: "you", recorderName: "Bob", text: "Appended." },
    { source: "mic", recorderName: "Carol", text: "Unlabelled." },
    { speaker: "speaker_0", speakerName: "You", text: "Local mapping." },
    { speaker: "speaker_0", speakerName: "You", speakerLocked: true, text: "Locked legacy." },
    { speakerName: "You", recorderName: "Dana", speakerLocked: true, text: "Locked session." },
  ].map((segment, index) => ({ ...segment, timestamp: index * 3 }));
  const mappings = { speaker_0: "You" };
  const options = { recorderLabel: "Ada" };
  const names = ["Ada", "Bob", "Carol", "You", "Ada", "Dana"];
  const txt = formatTxt(recorderNote, segments, mappings, options);
  const md = formatMd(recorderNote, segments, mappings, options);
  const srt = formatSrt(segments, mappings, recorderNote, options);
  const json = JSON.parse(formatJson(recorderNote, segments, mappings, options));

  assert.deepEqual(
    json.segments.map((segment) => segment.speaker),
    names
  );
  names.forEach((name, index) => {
    const timestamp = `00:00:${String(index * 3).padStart(2, "0")}`;
    assert.ok(txt.includes(`${name}:\n${segments[index].text}`));
    assert.ok(md.includes(`**${name}** \`${timestamp}\`\n${segments[index].text}`));
    assert.ok(srt.includes(`${name}: ${segments[index].text}`));
  });
});

test("exports keep different recorders' adjacent self lines separate", () => {
  const note = { title: "Planning", created_at: "2026-01-01T00:00:00Z" };
  const segments = [
    { source: "mic", speaker: "you", text: "old", timestamp: 0 },
    {
      source: "mic",
      speaker: "you",
      recorderName: "Bob",
      speakerName: "You",
      text: "new",
      timestamp: 1,
    },
  ];
  assert.match(formatTxt(note, segments, {}), /Bob:/);
  assert.match(formatMd(note, segments, {}), /\*\*Bob\*\*/);
  assert.match(formatSrt(segments, {}, note), /Bob: new/);
  assert.equal(JSON.parse(formatJson(note, segments, {})).segments[1].speaker, "Bob");
});

test("exports keep adjacent locked corrections separate from viewer-local self mappings", () => {
  const note = { title: "Planning", created_at: "2026-01-01T00:00:00Z" };
  const segment = {
    source: "mic",
    speaker: "speaker_0",
    speakerName: "You",
    recorderName: "Alice Recorder",
  };
  const segments = [
    { ...segment, text: "Viewer commitment.", timestamp: 0 },
    { ...segment, text: "Recorder commitment.", timestamp: 1, speakerLocked: true },
  ];
  const mappings = { speaker_0: "You" };
  const json = JSON.parse(formatJson(note, segments, mappings));
  assert.deepEqual(
    json.segments.map(({ speaker, text }) => ({ speaker, text })),
    [
      { speaker: "You", text: "Viewer commitment." },
      { speaker: "Alice Recorder", text: "Recorder commitment." },
    ]
  );
  assert.match(formatTxt(note, segments, mappings), /Alice Recorder:\nRecorder commitment\./);
  assert.match(
    formatMd(note, segments, mappings),
    /\*\*Alice Recorder\*\* `00:00:01`\nRecorder commitment\./
  );
  assert.match(formatSrt(segments, mappings, note), /Alice Recorder: Recorder commitment\./);
});

for (const [language, youLabel] of [
  ["en", "You"],
  ["de", "Du"],
]) {
  test(`exports preserve local mappings, locked corrections and session recorders in ${language}`, (t) => {
    changeLanguage(language);
    t.after(() => changeLanguage("en"));
    const note = { title: "Planning", created_at: "2026-01-01T00:00:00Z" };
    const segments = [
      {
        source: "mic",
        speaker: "speaker_0",
        speakerName: "You",
        recorderName: "Alice Recorder",
        text: "Viewer commitment.",
      },
      {
        source: "mic",
        speaker: "speaker_1",
        speakerName: youLabel,
        recorderName: "Alice Recorder",
        speakerLocked: true,
        text: "Recorder commitment.",
      },
      {
        source: "mic",
        speaker: "speaker_2",
        speakerName: "Carol",
        speakerLockSource: "user",
        text: "Corrected commitment.",
      },
      {
        source: "mic",
        speaker: "speaker_3",
        speakerName: "Old match",
        text: "Updated match.",
      },
      {
        source: "mic",
        speaker: "you",
        speakerName: "You",
        recorderName: "Bob Recorder",
        text: "Appended commitment.",
      },
    ].map((segment, index) => ({ ...segment, timestamp: index * 3 }));
    const mappings = {
      speaker_0: youLabel,
      speaker_1: youLabel,
      speaker_2: youLabel,
      speaker_3: "Updated name",
      you: "Original recorder",
    };
    const expectedNames = [youLabel, "Alice Recorder", "Carol", "Updated name", "Bob Recorder"];
    const txt = formatTxt(note, segments, mappings);
    const md = formatMd(note, segments, mappings);
    const srt = formatSrt(segments, mappings, note);
    const json = JSON.parse(formatJson(note, segments, mappings));
    assert.deepEqual(
      json.segments.map((segment) => segment.speaker),
      expectedNames
    );
    expectedNames.forEach((name, index) => {
      const text = segments[index].text;
      const timestamp = `00:00:${String(index * 3).padStart(2, "0")}`;
      assert.ok(txt.includes(`${name}:\n${text}`));
      assert.ok(md.includes(`**${name}** \`${timestamp}\`\n${text}`));
      assert.ok(srt.includes(`${name}: ${text}`));
    });
  });
}

test("the export keeps an explicitly named movable self row separate from an automatic match", () => {
  const note = { recorded_by_name: "Recorder" };
  const row = {
    source: "system",
    speaker: "speaker_0",
    speakerName: "You",
    recorderName: "Recorder",
  };
  const segments = [
    { ...row, timestamp: 0, text: "Automatic." },
    { ...row, timestamp: 1, text: "Explicit.", speakerNameFromUser: true },
  ];
  const result = JSON.parse(formatJson(note, segments, { speaker_0: "Profile" }));
  assert.deepEqual(
    result.segments.map((segment) => segment.speaker),
    ["Profile", "Recorder"]
  );
});

for (const [createdAt, expected] of [
  ["2026-08-04T13:02:00+0530", "2026-08-04T07:32:00.000Z"],
  ["2026-08-04T13:02:00-0700", "2026-08-04T20:02:00.000Z"],
  ["2026-08-04 13:02:00+0530", "2026-08-04T07:32:00.000Z"],
  ["2026-08-04 13:02:00-0700", "2026-08-04T20:02:00.000Z"],
  ["2026-08-04T13:02:00+05:30", "2026-08-04T07:32:00.000Z"],
  ["2026-08-04 13:02:00", "2026-08-04T13:02:00.000Z"],
]) {
  test(`note exports preserve the timezone in ${createdAt}`, () => {
    const { parseNoteDate } = require("../../src/helpers/transcriptFormatter");
    const parsed = parseNoteDate(createdAt);
    assert.equal(parsed.getTime(), Date.parse(expected));

    const date = new Date(expected);
    const expectedDate =
      date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) +
      " " +
      date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const note = { title: "Meeting", created_at: createdAt };
    assert.equal(JSON.parse(formatJson(note, [], {})).metadata.date, expectedDate);
    assert.ok(formatTxt(note, [], {}).includes(expectedDate));
    assert.ok(formatMd(note, [], {}).includes(expectedDate));
  });
}

test("note date parsing retains numeric timestamps and invalid-date fallback", () => {
  const { parseNoteDate } = require("../../src/helpers/transcriptFormatter");
  assert.equal(parseNoteDate(1_754_310_000_000).getTime(), 1_754_310_000_000);
  for (const value of [null, undefined, "", "not a date"]) {
    assert.ok(Number.isNaN(parseNoteDate(value).getTime()));
  }
});

test("clean copy keeps one line per speaker turn without timestamps or a header", () => {
  const output = formatClean(
    { title: "Planning", created_at: "2026-01-01T00:00:00Z" },
    [
      { speaker: "speaker_0", timestamp: 0, text: "Hello there." },
      { speaker: "speaker_0", timestamp: 30, text: "Still me." },
      { speaker: "speaker_1", timestamp: 32, text: "Yeah." },
    ],
    { speaker_0: "Ada" }
  );

  assert.equal(output, "Ada: Hello there. Still me.\nSpeaker 2: Yeah.");
});

test("clean copy of a transcript with no speakers is plain paragraphs", () => {
  const output = formatClean({}, [
    { timestamp: 0, text: "First part." },
    { timestamp: 1, text: "Same breath." },
    { timestamp: 10, text: "Later." },
  ]);

  assert.equal(output, "First part. Same breath.\n\nLater.");
});
