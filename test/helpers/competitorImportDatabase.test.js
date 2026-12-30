const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-comp-db-"));
const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getAppPath: () => process.cwd(),
        isReady: () => false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.NODE_ENV = "test";
const DatabaseManager = require("../../src/helpers/database.js");

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-comp-db-"));
  try {
    return new DatabaseManager();
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

test("importNotes supports per-row noteType, 2-level subfolders, reserved name fallback, and no ghost folders on 0-row re-import", (t) => {
  const db = createDb(t);
  if (!db) return;

  const rows = [
    {
      clientNoteId: "11111111-1111-4111-8111-111111111111",
      sourceFile: "notion:a1",
      title: "Architecture",
      content: "System design overview",
      noteType: "personal",
      folderName: "Notion",
      subfolderName: "Engineering / Backend",
      transcript: null,
      participants: null,
      createdAt: "2026-07-01 09:00:00",
    },
    {
      clientNoteId: "22222222-2222-4222-8222-222222222222",
      sourceFile: "notion:a2",
      title: "Personal Journal",
      content: "Private reflections",
      noteType: "personal",
      folderName: "Notion",
      subfolderName: "Personal",
      transcript: null,
      participants: null,
      createdAt: "2026-07-02 09:00:00",
    },
  ];

  const result = db.importNotes(rows, { folderName: "Notion" });
  assert.equal(result.success, true);
  assert.equal(result.imported, 2);
  assert.deepEqual(result.errors, []);

  const folders = db.getFolders();
  const root = folders.find((f) => f.name === "Notion" && f.parent_folder_id === null);
  assert.ok(root);

  const note1 = db.getNote(result.noteIds[0]);
  assert.equal(note1.note_type, "personal");
  const sub1 = folders.find((f) => f.id === note1.folder_id);
  assert.equal(sub1.name, "Engineering / Backend");
  assert.equal(sub1.parent_folder_id, root.id);

  const note2 = db.getNote(result.noteIds[1]);
  const sub2 = folders.find((f) => f.id === note2.folder_id);
  assert.equal(sub2.parent_folder_id, root.id);
  assert.equal(sub2.name, "Notion - Personal");

  // Re-importing duplicates with a different folderName must NOT create an empty ghost folder.
  const rerun = db.importNotes(rows, { folderName: "GhostFolder" });
  assert.equal(rerun.imported, 0);
  assert.equal(rerun.skipped, 2);
  assert.equal(
    db.getFolders().some((f) => f.name === "GhostFolder"),
    false
  );

  db.db.close();
});

test("importTranscriptions and cloud-pulled imported rows are excluded from backfillAnalyticsHistoryBatch", (t) => {
  const db = createDb(t);
  if (!db) return;

  const importedRows = [
    {
      clientTranscriptionId: "33333333-3333-4333-8333-333333333333",
      text: "Imported from Wispr Flow with ten words for testing.",
      rawText: "um imported from wispr flow with ten words for testing",
      audioDurationMs: 4200,
      provider: "import:wispr-flow",
      model: "wispr",
      timestamp: "2026-08-01T12:00:00Z",
    },
  ];

  const first = db.importTranscriptions(importedRows);
  assert.equal(first.success, true);
  assert.equal(first.imported, 1);
  assert.equal(first.skipped, 0);

  const second = db.importTranscriptions(importedRows);
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 1);

  assert.deepEqual(db.getImportedClientTranscriptionIds(importedRows), [
    "33333333-3333-4333-8333-333333333333",
  ]);

  // Simulate Device B pulling an imported transcription from cloud sync: provider must persist!
  const pulled = db.upsertTranscriptionFromCloud({
    id: "cloud-tx-imported",
    client_transcription_id: "44444444-4444-4444-8444-444444444444",
    text: "Pulled Wispr Flow history on Device B.",
    raw_text: null,
    status: "completed",
    provider: "import:wispr-flow",
    model: "wispr",
    audio_duration_ms: 3100,
    created_at: "2026-08-02T12:00:00Z",
  });
  assert.equal(pulled.provider, "import:wispr-flow");

  // Save one real dictation and run the real analytics backfill method.
  const real = db.saveTranscription("A real OpenWhispr dictation.");
  const backfill = db.backfillAnalyticsHistoryBatch();
  assert.equal(backfill.inserted, 1);

  const eventIds = db.db
    .prepare("SELECT event_id FROM analytics_events")
    .all()
    .map((r) => r.event_id);
  assert.equal(eventIds.includes(real.transcription.client_transcription_id), true);
  assert.equal(eventIds.includes("33333333-3333-4333-8333-333333333333"), false);
  assert.equal(eventIds.includes("44444444-4444-4444-8444-444444444444"), false);

  db.db.close();
});
