// Saved screen captures are personal rows: scoped like history, claimed at
// sign-in when saved signed out, and removed with their account.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");

const A = "account-a";
const B = "account-b";

const save = (db, name, withRaw = false) =>
  db.saveCapture({
    imagePath: `/captures/${name}.png`,
    rawImagePath: withRaw ? `/captures/${name}-raw.png` : null,
    transcript: name,
  });
const listed = (db) =>
  db
    .getCaptures()
    .map((row) => row.transcript)
    .sort();
const age = (db, id, days) =>
  db.db
    .prepare("UPDATE captures SET created_at = datetime('now', ?) WHERE id = ?")
    .run(`-${days} days`, id);

test("an account lists, reads, counts and deletes only its own captures", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId(A);
  const mine = save(db, "a");
  db.setActiveAccountId(B);
  const theirs = save(db, "b");

  assert.deepEqual(listed(db), ["b"]);
  assert.equal(db.getCapturesCount(), 1);
  assert.equal(db.getCapture(mine.id), null);
  assert.deepEqual(db.deleteCapture(mine.id), { success: false, capture: null });
  assert.deepEqual(db.deleteAllCaptures(), { deleted: 1, files: ["/captures/b.png"] });

  db.setActiveAccountId(A);
  assert.deepEqual(listed(db), ["a"]);
  assert.equal(db.getCapture(theirs.id), null);
  assert.equal(db.deleteCapture(mine.id).success, true);
  assert.equal(db.getCapturesCount(), 0);
});

test("signed out shows a sole account's captures, and only unattributed ones once the device is shared", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId(A);
  save(db, "a");
  db.setActiveAccountId(null);
  save(db, "signed out");
  assert.deepEqual(listed(db), ["a", "signed out"]);

  db.setActiveAccountId(B);
  db.setActiveAccountId(null);
  assert.deepEqual(listed(db), ["signed out"]);
});

test("a capture saved signed out joins the account that signs in", (t) => {
  const db = createDb(t);
  if (!db) return;
  const capture = save(db, "signed out");

  db.setActiveAccountId(A);
  assert.deepEqual(listed(db), ["signed out"]);
  db.claimSignedOutLocalRows();
  assert.equal(
    db.db.prepare("SELECT account_id FROM captures WHERE id = ?").get(capture.id).account_id,
    A
  );

  db.setActiveAccountId(B);
  db.claimSignedOutLocalRows();
  assert.deepEqual(listed(db), []);
  assert.equal(db.getCapture(capture.id), null);
});

test("deleting an account returns its capture files and leaves another account's captures", (t) => {
  const db = createDb(t);
  if (!db) return;
  save(db, "signed out");
  db.setActiveAccountId(B);
  save(db, "b");
  db.setActiveAccountId(A);
  save(db, "a1", true);
  save(db, "a2");

  const result = db.deleteAccountData(A);

  assert.deepEqual(result.deletedCaptureFiles.sort(), [
    "/captures/a1-raw.png",
    "/captures/a1.png",
    "/captures/a2.png",
  ]);
  assert.deepEqual(
    db.db
      .prepare("SELECT transcript FROM captures ORDER BY id")
      .all()
      .map((row) => row.transcript),
    ["signed out", "b"]
  );
});

test("pruning removes the captures in view older than the retention and returns their files", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId(B);
  age(db, save(db, "b old").id, 40);
  db.setActiveAccountId(null);
  age(db, save(db, "signed out old", true).id, 40);
  db.setActiveAccountId(A);
  age(db, save(db, "a old").id, 31);
  age(db, save(db, "a recent").id, 29);

  assert.deepEqual(db.pruneExpiredCaptures(0), { deleted: 0, files: [] });
  assert.deepEqual(db.pruneExpiredCaptures("never"), { deleted: 0, files: [] });

  const pruned = db.pruneExpiredCaptures(30);
  assert.equal(pruned.deleted, 2);
  assert.deepEqual(pruned.files.sort(), [
    "/captures/a old.png",
    "/captures/signed out old-raw.png",
    "/captures/signed out old.png",
  ]);
  assert.deepEqual(listed(db), ["a recent"]);
  assert.deepEqual(db.pruneExpiredCaptures(30), { deleted: 0, files: [] });

  db.setActiveAccountId(B);
  assert.deepEqual(listed(db), ["b old"]);
});
