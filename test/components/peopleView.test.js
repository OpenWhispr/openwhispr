const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const i18next = require("i18next");
const { initReactI18next } = require("react-i18next");
const { renderStatic } = require("../helpers/harness/reactSsr");

const DAY = 86_400_000;
const NOW = Date.now();

async function ensureI18n() {
  if (i18next.isInitialized) return;
  const en = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../src/locales/en/translation.json"), "utf8")
  );
  await i18next.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
}

const summary = (overrides) => ({
  key: "p:1",
  profileId: 1,
  name: "Tomas",
  email: "tomas@example.com",
  isSelf: false,
  state: "learning",
  clipCount: 0,
  clipMeetings: 0,
  review: null,
  meetingCount: 1,
  lastMetAt: NOW - DAY,
  suggestionCount: 0,
  ...overrides,
});

const line = (timestamp, text) => ({
  source: "system",
  timestamp,
  end: timestamp + 3,
  text,
  speaker: "speaker_0",
  recordingId: "rec1",
});

const suggestion = (i, overrides = {}) => ({
  id: `s${i}`,
  kind: "line",
  noteId: 4,
  noteTitle: "Weekly",
  noteDate: NOW - DAY,
  recordingId: "rec1",
  line: line(i * 5, `Suggested line ${i}`),
  lineKey: `system|${i * 5}|x`,
  speakerId: "speaker_0",
  durationMs: 3000,
  certainty: 0.4,
  certaintyLabel: "unsure",
  appProfileId: 1,
  appLabel: "Tomas",
  ...overrides,
});

const detail = (overrides) => ({
  ...summary(),
  meetings: [
    {
      noteId: 4,
      title: "Weekly",
      date: NOW - DAY,
      folderId: null,
      spaceId: 1,
      spoke: true,
      invited: true,
      lines: 3,
      recordingExpiresAt: NOW + 12 * DAY - 1000,
    },
    {
      noteId: 5,
      title: "Roadmap",
      date: NOW - 9 * DAY,
      folderId: null,
      spaceId: 1,
      spoke: false,
      invited: true,
      lines: 0,
      recordingExpiresAt: null,
    },
  ],
  clips: [],
  suggestions: [],
  ...overrides,
});

test("the list pins You, then splits people by whether their voice is known", async () => {
  const { groupPeople } = await import("../../src/components/people/usePeople.ts");
  const people = [
    summary({ key: "self", profileId: null, name: "You", isSelf: true, state: "none" }),
    summary({ key: "p:1", name: "Tomas", state: "confident", clipCount: 9 }),
    summary({ key: "p:2", name: "Legacy", state: "learning", clipCount: 0 }),
    summary({
      key: "e:kim@example.com",
      profileId: null,
      name: "Kim",
      email: "kim@example.com",
      state: "none",
    }),
  ];
  const groups = groupPeople(people);
  assert.equal(groups.self.key, "self");
  assert.deepEqual(
    groups.known.map((person) => person.name),
    ["Tomas", "Legacy"]
  );
  assert.deepEqual(
    groups.noVoice.map((person) => person.name),
    ["Kim"]
  );
  const searched = groupPeople(people, "KIM@");
  assert.equal(searched.self, null);
  assert.deepEqual(
    searched.noVoice.map((person) => person.name),
    ["Kim"]
  );
});

test("an invitee who gets a voice stays selected under their new key", async () => {
  const { findSamePerson } = await import("../../src/components/people/usePeople.ts");
  const before = summary({ key: "e:kim@example.com", profileId: null, email: "kim@example.com" });
  const after = [summary({ key: "p:9", profileId: 9, name: "Kim", email: "kim@example.com" })];
  assert.equal(findSamePerson(after, before).key, "p:9");
  assert.equal(findSamePerson(after, null), null);
});

test("a person's page shows their voice, meetings and how long recordings are kept", async () => {
  await ensureI18n();
  const { PersonDetail } = await import("../../src/components/people/PersonDetail.tsx");
  const html = renderStatic(PersonDetail, {
    person: detail({
      state: "confident",
      clipCount: 28,
      clipMeetings: 5,
      review: { right: 41, wrong: 2, lines: 43, meetings: 3, score: 41 / 43 },
    }),
    people: [summary()],
    onAnswer: async () => {},
    onRemoveClip: () => {},
    onDelete: () => {},
    onMerge: () => {},
    onOpenNote: () => {},
  });
  assert.ok(html.includes("Confident · names Tomas automatically"));
  assert.ok(html.includes("41 of 43"));
  assert.ok(html.includes("lines right in your last 3 reviews"));
  assert.ok(html.includes("recording kept 12 more days"));
  assert.ok(html.includes("invited, didn&#x27;t speak"));
  assert.ok(html.includes("No verified clips yet."));
  assert.ok(html.includes("Nothing to review right now."));
});

test("suggestions come three at a time with a way to see more", async () => {
  await ensureI18n();
  const { PersonDetail } = await import("../../src/components/people/PersonDetail.tsx");
  const html = renderStatic(PersonDetail, {
    person: detail({
      suggestions: [1, 2, 3, 4, 5].map((i) => suggestion(i)),
      suggestionCount: 5,
    }),
    people: [summary()],
    onAnswer: async () => {},
    onRemoveClip: () => {},
    onDelete: () => {},
    onMerge: () => {},
    onOpenNote: () => {},
  });
  assert.ok(html.includes("5 to review"));
  assert.equal(html.split("Suggested line").length - 1, 3);
  assert.ok(html.includes("Show 2 more"));
  assert.equal(html.split("It&#x27;s Tomas").length - 1, 3);
  assert.ok(html.includes("unsure match"));
});

test("someone with no voice is offered unnamed speakers from their meetings", async () => {
  await ensureI18n();
  const { PersonDetail } = await import("../../src/components/people/PersonDetail.tsx");
  const html = renderStatic(PersonDetail, {
    person: detail({
      key: "e:oskar@example.com",
      profileId: null,
      name: "Oskar",
      email: "oskar@example.com",
      state: "none",
      suggestions: [
        suggestion(1, { kind: "speaker", speakerId: "speaker_2", lineCount: 205, certainty: null }),
      ],
    }),
    people: [summary()],
    onAnswer: async () => {},
    onRemoveClip: () => {},
    onDelete: () => {},
    onMerge: () => {},
    onOpenNote: () => {},
  });
  assert.ok(html.includes("No voice yet"));
  assert.ok(html.includes("Speaker 3: "));
  assert.ok(html.includes("205 lines from this speaker"));
  assert.ok(html.includes("Is any of them Oskar?"));
  assert.ok(!html.includes("More actions"));
});
