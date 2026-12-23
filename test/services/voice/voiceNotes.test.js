const test = require("node:test");
const assert = require("node:assert/strict");

test("a spoken subject needs evidence together even within a single note", async () => {
  const { selectSpokenNoteExcerpts } = await import("../../../src/services/voice/voiceNotes.ts");
  for (const separator of [". ", "; ", "\n", "\n\n"]) {
    const content = "The theater door is blue" + separator + "the warehouse roof is red.";
    const note = { id: 1, title: "Repairs", content };
    assert.deepEqual(selectSpokenNoteExcerpts("theater roof", [note]), []);
    const [match] = selectSpokenNoteExcerpts("theater door", [note]);
    assert.match(match.content, /door is blue/);
    assert.doesNotMatch(match.content, /red/);
    assert.equal(note.content, content);
  }
});

test("a shared note title can supply the subject while the evidence stays with its qualifier", async () => {
  const { selectSpokenNoteExcerpts } = await import("../../../src/services/voice/voiceNotes.ts");
  const note = {
    id: 2,
    title: "Summer Forum",
    content: "Opening speaker: Dr. Pérez. Closing speaker: J. Han.",
  };
  assert.deepEqual(selectSpokenNoteExcerpts("opening speaker Summer Forum", [note]), [
    { ...note, content: "Opening speaker: Dr. Pérez." },
  ]);
  assert.deepEqual(selectSpokenNoteExcerpts("summer forum", [note]), [note]);
});

test("a title cannot supply the owner of a detail explicitly assigned to someone else", async () => {
  const { selectSpokenNoteExcerpts } = await import("../../../src/services/voice/voiceNotes.ts");
  const note = { id: 1, title: "Lighthouse", content: "The warehouse has a red roof." };
  assert.deepEqual(selectSpokenNoteExcerpts("lighthouse roof", [note]), []);
  assert.deepEqual(selectSpokenNoteExcerpts("warehouse roof", [note]), [note]);
  for (const content of [
    "It has a red roof.",
    "The lighthouse has a red roof.",
    "The roof has tiles.",
  ]) {
    const match = { ...note, content };
    assert.deepEqual(selectSpokenNoteExcerpts("lighthouse roof", [match]), [match]);
  }
});

test("keep dependent facts and corrections in the evidence for a spoken subject", async () => {
  const { selectSpokenNoteExcerpts } = await import("../../../src/services/voice/voiceNotes.ts");
  const note = {
    id: 3,
    title: "Inventory",
    content: "The studio’s rear door was green. It is now blue. The side gate is white.",
  };
  assert.deepEqual(selectSpokenNoteExcerpts("studio side gate", [note]), []);
  const [match] = selectSpokenNoteExcerpts("studio's rear door", [note]);
  assert.equal(match.content, "The studio’s rear door was green.\nIt is now blue.");
  const newer = { id: 4, title: "Update", content: "The studio rear door is now black." };
  assert.deepEqual(selectSpokenNoteExcerpts("studio rear door", [note, newer]), [match, newer]);
  for (const separator of ["\n", "; ", "\n\n"]) {
    const correction = {
      ...note,
      content:
        "The studio rear door was green." +
        separator +
        "Correction: it is now blue. The roof is red.",
    };
    const [corrected] = selectSpokenNoteExcerpts("studio rear door", [correction]);
    assert.equal(corrected.content, "The studio rear door was green.\nCorrection: it is now blue.");
  }
});

test("a one-word subject keeps nearby details, even when only the body names it", async () => {
  const { selectSpokenNoteExcerpts } = await import("../../../src/services/voice/voiceNotes.ts");
  const note = { id: 1, title: "Things to do", content: "Book the concert. Tickets are $35." };
  assert.deepEqual(selectSpokenNoteExcerpts("concert", [note]), [note]);
  assert.deepEqual(selectSpokenNoteExcerpts("movie", [note]), []);
});
