const test = require("node:test");
const assert = require("node:assert/strict");
const { openApp, deferred } = require("./harness/quitApp");

// A quit must never lose typed or spoken text without a word: after it, the text is on disk
// when the app starts again, or the user was asked before the app closed.

const TEXT = "typed just before quitting";
const failOn =
  (channel, error = "SQLITE_BUSY") =>
  (name) => {
    if (name === channel) throw new Error(error);
  };
const asked = (app) => app.prompts.length > 0;
const closedOnlyAfterSaving = (app, ...texts) => {
  assert.equal(app.exited, true, "the app closed");
  assert.equal(app.prompts.length, 0, "with nothing to ask");
  const stored = app.afterRestart();
  for (const text of texts)
    assert.ok(stored.includes(text), `"${text}" is on disk after a restart`);
};

test("a save that fails once at quit is tried again", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  let failures = 0;
  app.write = (name) => {
    if (name === "updateNote" && failures++ === 0) throw new Error("SQLITE_BUSY");
  };
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

for (const [how, write] of [
  ["throws", failOn("updateNote")],
  ["is refused", (name) => name === "updateNote" && { answer: { success: false, error: "disk" } }],
]) {
  test(`a save that ${how} at quit asks first, and keeping the app open keeps the edit`, async (t) => {
    const app = await openApp(t);
    if (!app) return;
    const [note] = app.notes;
    await app.show(note);
    await app.type(note, TEXT);
    app.write = write;
    await app.quit();
    await app.timeOut();
    assert.ok(asked(app), "the user hears the edit isn't saved");
    assert.equal(app.exited, false, "and the app stays open");
    assert.equal(app.shown, 1, "with its window in front");

    app.write = () => {};
    app.prompts.length = 0;
    await app.quit();
    await app.timeOut();
    closedOnlyAfterSaving(app, TEXT);
  });
}

test("a save still running at the time limit asks before closing", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  const held = deferred();
  app.write = (name) => (name === "updateNote" ? held.promise : undefined);
  await app.quit();
  await app.timeOut();
  assert.ok(asked(app));
  assert.equal(app.exited, false);
  app.write = () => {};
  held.resolve();
  await app.settle();
  app.prompts.length = 0;
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

test("the user can quit without the edit", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  app.answer = 1;
  await app.quit();
  await app.timeOut();
  assert.equal(app.prompts.length, 1, "asked once");
  assert.equal(app.exited, true);
});

test("a save that fails once the app is shutting down offers to try again", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  const sidecars = deferred();
  app.sidecars = sidecars.promise;
  await app.quit();
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  app.onPrompt = () => (app.write = () => {});
  sidecars.resolve();
  await app.settle();
  await app.timeOut();
  assert.equal(app.prompts.length, 1);
  assert.equal(app.prompts[0].buttons[0], "common.retry");
  assert.equal(app.exited, true);
  assert.ok(app.afterRestart().includes(TEXT));
});

test("an update install waits for the save, and for the answer when it fails", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  assert.equal(await app.saveBeforeInstall(), false, "the user keeps the app open");
  assert.equal(app.prompts.length, 1);
  app.write = () => {};
  assert.equal(await app.saveBeforeInstall(), true);
  app.main.updateManager.isQuittingForUpdate = true;
  await app.quit();
  assert.equal(app.exited, false, "the installer ends the app itself");
  assert.ok(app.afterRestart().includes(TEXT));
});

test("a failed save never replaces what was typed or synced after it", async (t) => {
  const app = await openApp(t, { noteCount: 2 });
  if (!app) return;
  const [first, second] = app.notes;
  // Fails only after a newer save of the note was stored.
  await app.show(first);
  await app.type(first, "older words");
  const held = deferred();
  app.write = (name) => name === "updateNote" && held.promise;
  await app.pause();
  app.write = () => {};
  await app.type(first, "newer words");
  await app.pause();
  held.resolve({ answer: { success: false, error: "disk" } });
  await app.settle();
  // Fails, then another device's edit arrives.
  await app.show(second);
  await app.type(second, "typed on this device");
  app.write = failOn("updateNote");
  await app.pause();
  app.write = () => {};
  app.db().updateNote(second.id, { content: "typed on another device" });
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "newer words", "typed on another device", "typed on this device");
  assert.ok(!app.afterRestart().includes("older words"));
});

test("Reset app data restarts without asking about the notes it erased", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.db().db.close();
  await app.quit();
  await app.timeOut();
  assert.equal(app.prompts.length, 0);
  assert.equal(app.exited, true);
});

test("an ordinary save that failed earlier is tried again at quit", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  await app.pause();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

test("a save that failed when its note was left is tried again at quit, with the open note's", async (t) => {
  const app = await openApp(t, { noteCount: 2 });
  if (!app) return;
  const [first, second] = app.notes;
  await app.show(first);
  await app.type(first, "in the first note");
  app.write = failOn("updateNote");
  await app.show(second);
  app.write = () => {};
  await app.type(second, "in the second note");
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "in the first note", "in the second note");
});

test("a save that failed when the Notes page was left is tried again at quit", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  await app.leaveNotes();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

test("text typed while the app is shutting down is saved", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, "first");
  const sidecars = deferred();
  app.sidecars = sidecars.promise;
  await app.quit();
  assert.equal(app.exited, false);
  await app.type(note, `first, then ${TEXT}`);
  sidecars.resolve();
  await app.settle();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

test("quit waits for a vanished note's edits to reach their copy", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.vanish(note, { heard: false });
  const held = deferred();
  app.write = (name) => (name === "saveNote" ? held.promise : undefined);
  await app.quit();
  assert.equal(app.exited, false);
  held.resolve();
  await app.settle();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

for (const heard of [true, false]) {
  test(`quit waits for a vanished recording's copy (${heard ? "already being made" : "found out at quit"})`, async (t) => {
    const app = await openApp(t);
    if (!app) return;
    const [note] = app.notes;
    await app.record(note, "spoken before the note vanished");
    const held = deferred();
    app.write = (name) => (name === "saveNote" ? held.promise : undefined);
    app.vanish(note, { heard });
    await app.settle();
    await app.quit();
    app.say("spoken while the copy was made");
    held.resolve();
    await app.settle();
    await app.timeOut();
    closedOnlyAfterSaving(app, "spoken before the note vanished", "spoken while the copy was made");
  });
}

test("a vanished recording whose copy fails asks before closing", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before the note vanished");
  app.write = failOn("saveNote");
  app.vanish(note);
  await app.quit();
  await app.timeOut();
  assert.ok(asked(app));
  assert.equal(app.exited, false);
});

test("a live transcript that can't be saved asks before closing", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before quitting");
  app.write = failOn("updateNote");
  await app.quit();
  await app.timeOut();
  assert.ok(asked(app));
  assert.equal(app.exited, false);
});

test("quit waits for a stopping meeting's last lines", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before Stop");
  const main = deferred();
  app.stopMain = () => main.promise;
  const stopped = app.meeting.stopRecording();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await app.settle();
  await app.quit();
  app.say("the last line");
  main.resolve({ success: true });
  if (!app.exited) await stopped;
  await app.settle();
  await app.timeOut();
  closedOnlyAfterSaving(app, "spoken before Stop", "the last line");
});

test("a meeting still stopping at the time limit asks before closing", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before Stop");
  const main = deferred();
  app.stopMain = () => main.promise;
  const stopped = app.meeting.stopRecording();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await app.quit();
  await app.timeOut();
  assert.ok(asked(app));
  assert.equal(app.exited, false);
  main.resolve({ success: true });
  await stopped;
});

test("a meeting whose final transcript failed to save is tried again at quit", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before Stop");
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "spoken before Stop");
});

test("a quit with nothing to save closes without asking", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  await app.show(app.notes[0]);
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "before");
});
