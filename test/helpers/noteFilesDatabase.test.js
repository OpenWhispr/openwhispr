// The mirror against the real database, for what a stand-in can't show: the real
// rows. Skips where the native binding is built
// for Electron; run with ELECTRON_RUN_AS_NODE=1 npx electron --test <this file>.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Module = require("node:module");

let userDataDir;
const originalLoad = Module._load;
Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getName: () => "test",
        getVersion: () => "0.0.0",
        isPackaged: false,
        on: () => {},
        isReady: () => false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let DatabaseManager;
let createNoteFilesSync;
try {
  DatabaseManager = require("../../src/helpers/database");
  ({ createNoteFilesSync } = require("../../src/helpers/noteFilesSync"));
} finally {
  Module._load = originalLoad;
}

function setup(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-note-files-db-"));
  const basePath = path.join(userDataDir, "notes");
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  let db;
  try {
    db = new DatabaseManager();
  } catch (error) {
    t.skip(`better-sqlite3 isn't built for this runtime: ${error.message}`);
    return null;
  }
  t.after(() => db.db.close());
  const noteFiles = createNoteFilesSync({ getDatabase: () => db, getSpeakerMappings: () => ({}) });
  t.after(() => noteFiles.disable());
  return { db, noteFiles, basePath };
}

const saveNote = (db, title, folderId, spaceId) =>
  db.saveNote(title, `${title} body`, "personal", null, null, folderId, spaceId).note;

function allFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(dir, entry.name);
    return entry.isDirectory() ? allFiles(entryPath) : [entryPath];
  });
}

function dirOf(basePath, noteId) {
  const matches = allFiles(basePath).filter((file) => path.basename(file).startsWith(`${noteId}-`));
  assert.equal(matches.length, 1, `note ${noteId}: ${matches}`);
  return path.relative(basePath, path.dirname(matches[0])).split(path.sep).join("/");
}

test("real rows land in the layout and follow renames and deletes", async (t) => {
  const context = setup(t);
  if (!context) return;
  const { db, noteFiles, basePath } = context;
  const folder = db.createFolder("General").folder;
  const otherFolder = db.createFolder("Ideas").folder;
  const note = saveNote(db, "Retro", folder.id, null);
  const otherNote = saveNote(db, "Mine", otherFolder.id, null);

  await noteFiles.enable(basePath);

  assert.equal(dirOf(basePath, note.id), "Private notes/General");
  assert.equal(dirOf(basePath, otherNote.id), "Private notes/Ideas");

  db.renameFolder(folder.id, "Archive");
  noteFiles.containersChanged();
  await noteFiles.flush();
  assert.equal(dirOf(basePath, note.id), "Private notes/Archive");
  assert.equal(dirOf(basePath, otherNote.id), "Private notes/Ideas");

  const { noteIds } = db.deleteFolder(folder.id);
  assert.deepEqual(noteIds, [note.id]);
  for (const noteId of noteIds) noteFiles.deleteNote(noteId);
  noteFiles.containersChanged();
  await noteFiles.flush();
  assert.equal(
    allFiles(basePath).some((file) => path.basename(file).startsWith(`${note.id}-`)),
    false
  );
  assert.equal(fs.existsSync(path.join(basePath, "Private notes/Archive")), false);
  assert.equal(
    db.getMirrorFiles(fs.realpathSync(basePath), note.id).length,
    0,
    "the record forgets removed files"
  );
});

test("the mirror keeps an edit made outside the app when it writes the note again", async (t) => {
  const context = setup(t);
  if (!context) return;
  const { db, noteFiles, basePath } = context;
  const note = saveNote(db, "Kept", null, null);
  await noteFiles.enable(basePath);
  const dir = path.join(basePath, dirOf(basePath, note.id));
  fs.appendFileSync(path.join(dir, `${note.id}-kept.md`), "\nmine");

  db.updateNote(note.id, { title: "Renamed" });
  noteFiles.writeNote(db.getNote(note.id));
  await noteFiles.flush();

  assert.match(fs.readFileSync(path.join(dir, `edited-${note.id}-kept.md`), "utf8"), /mine$/);
  assert.equal(fs.existsSync(path.join(dir, `${note.id}-renamed.md`)), true);
});

test("startup removes a recorded empty upload companion and reveals its transcript", async (t) => {
  const context = setup(t);
  if (!context) return;
  const { db, noteFiles, basePath } = context;
  const note = db.saveNote(
    "Uploaded audio",
    "",
    "upload",
    null,
    null,
    null,
    null,
    JSON.stringify([{ text: "A recorded transcript." }])
  ).note;
  await noteFiles.enable(basePath);
  const transcriptPath = noteFiles.notePath(note.id);
  const companionPath = path.join(path.dirname(transcriptPath), `${note.id}-uploaded-audio.md`);
  const contents = `---\nid: ${note.id}\ntitle: "Uploaded audio"\ntype: upload\nspace: "Private"\nfolder: "Personal"\ncreated: ${note.created_at}\nupdated: ${note.updated_at}\n---\n\n`;
  // Seed the recorded pair written before transcript-only exports were supported.
  fs.writeFileSync(companionPath, contents);
  db.recordMirrorFile(fs.realpathSync(basePath), {
    relPath: path.relative(basePath, companionPath).split(path.sep).join("/"),
    ownerId: note.id,
    kind: "note",
    hash: crypto.createHash("sha256").update(contents).digest("hex"),
  });

  noteFiles.disable();
  await noteFiles.enable(basePath, { skipRebuild: true });
  await noteFiles.flush();

  assert.equal(fs.existsSync(companionPath), false);
  assert.equal(noteFiles.notePath(note.id), transcriptPath);
  assert.deepEqual(allFiles(basePath), [transcriptPath]);
});

test("unrelated folder changes and restart leave an edited upload transcript in place", async (t) => {
  const context = setup(t);
  if (!context) return;
  const { db, noteFiles, basePath } = context;
  const note = db.saveNote(
    "Uploaded audio",
    "",
    "upload",
    null,
    null,
    null,
    null,
    JSON.stringify([{ text: "A recorded transcript." }])
  ).note;
  await noteFiles.enable(basePath);
  const transcriptPath = noteFiles.notePath(note.id);
  const edited = `${fs.readFileSync(transcriptPath, "utf8")}\nExternal correction.`;
  fs.writeFileSync(transcriptPath, edited);

  db.createFolder("Unrelated");
  noteFiles.containersChanged();
  await noteFiles.flush();
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), edited);
  assert.deepEqual(allFiles(basePath), [transcriptPath]);

  noteFiles.disable();
  await noteFiles.enable(basePath, { skipRebuild: true });
  await noteFiles.flush();
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), edited);
  assert.deepEqual(allFiles(basePath), [transcriptPath]);
});

test("mirror summaries distinguish transcript-only uploads from notes, drafts and empty transcripts", (t) => {
  const context = setup(t);
  if (!context) return;
  const { db } = context;
  const transcript = JSON.stringify([{ text: "Spoken words" }]);
  const cases = [
    { name: "upload", expected: 1 },
    { name: "notes", content: "Notes", expected: 0 },
    { name: "summary", enhanced_content: "Summary", expected: 0 },
    {
      name: "whitespace",
      content:
        "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f",
      enhanced_content: "\ufeff\u3000",
      expected: 1,
    },
    { name: "zero-width content", content: "\u200b", expected: 0 },
    { name: "NUL content", content: "\0", expected: 0 },
    { name: "personal", note_type: "personal", expected: 0 },
    { name: "meeting", note_type: "meeting", expected: 0 },
    { name: "draft", transcript: null, expected: 0 },
    { name: "empty array", transcript: "[]", expected: 0 },
    {
      name: "blank transcript",
      transcript: JSON.stringify([{ text: "\n\u00a0\ufeff" }]),
      expected: 0,
    },
    {
      name: "later text",
      transcript: JSON.stringify([{ text: "" }, { text: "Spoken words" }]),
      expected: 1,
    },
    { name: "invalid JSON", transcript: "invalid", expected: 0 },
    { name: "object", transcript: JSON.stringify({ text: "Spoken words" }), expected: 0 },
    {
      name: "primitive segments",
      transcript: JSON.stringify(["Spoken words", null, 1]),
      expected: 0,
    },
  ];
  const rows = cases.map((fields) => {
    const note = db.saveNote(fields.name, "", fields.note_type || "upload").note;
    db.db
      .prepare("UPDATE notes SET content = ?, enhanced_content = ?, transcript = ? WHERE id = ?")
      .run(
        fields.content ?? "",
        fields.enhanced_content ?? "",
        "transcript" in fields ? fields.transcript : transcript,
        note.id
      );
    return { id: note.id, ...fields };
  });
  const summaries = db.getMirrorNoteSummaries();
  for (const row of rows) {
    const summary = summaries.find((candidate) => candidate.id === row.id);
    assert.equal(summary.is_transcript_only_upload, row.expected, row.name);
  }
});

test("the old layout moves over", async (t) => {
  const context = setup(t);
  if (!context) return;
  const { db, noteFiles, basePath } = context;
  const folder = db.createFolder("General").folder;
  const mine = saveNote(db, "Mine", folder.id, null);

  const legacyDir = path.join(basePath, "General");
  fs.mkdirSync(legacyDir, { recursive: true });
  const old = (note) =>
    `---\nid: ${note.id}\ntitle: ${note.title}\ntype: personal\nfolder: General\ncreated: ${note.created_at}\nupdated: y\n---\n\n${note.content}`;
  fs.writeFileSync(path.join(legacyDir, `${mine.id}-mine.md`), old(mine));

  await noteFiles.enable(basePath, { skipRebuild: true });
  await noteFiles.flush();

  assert.equal(dirOf(basePath, mine.id), "Private notes/General");
  assert.equal(fs.existsSync(path.join(legacyDir, `${mine.id}-mine.md`)), false);
  assert.equal(fs.existsSync(legacyDir), false);
});
