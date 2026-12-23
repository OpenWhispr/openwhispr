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
    assert.deepEqual(app.shutDown(), [], "with nothing of it shut down");
    assert.equal(app.windowsQuitting(), false);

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
  let installs = 0;
  const install = () => ++installs;
  assert.equal(await app.install(install), false, "the user keeps the app open");
  assert.equal(installs, 0);
  assert.equal(app.prompts.length, 1);
  app.write = () => {};
  assert.equal(await app.install(install), 1, "what the updater answered");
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

test("a failing save never replaces an edit synced before its failure is known", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  const held = deferred();
  app.write = (name) => name === "updateNote" && held.promise;
  await app.pause();
  app.db().updateNote(note.id, { content: "typed on another device" });
  app.write = () => {};
  held.resolve({ answer: { success: false, error: "disk" } });
  await app.settle();
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT, "typed on another device");
});

test("an edit whose copy failed too never replaces a newer save", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = (name) => {
    if (name !== "getNote") throw new Error("SQLITE_FULL");
  };
  await app.pause();
  app.db().updateNote(note.id, { content: "typed on another device" });
  await app.show(note);
  app.write = () => {};
  await app.type(note, "typed on another device, then here");
  await app.pause();
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT, "typed on another device, then here");
});

test("a failed save never replaces an edit that arrived while it was being typed", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.db().updateNote(note.id, { content: "typed on another device" });
  await app.show(note);
  app.write = failOn("updateNote");
  await app.pause();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT, "typed on another device");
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

// Two sessions on one note: the first one's last lines never reached it.
async function recordAgainAfterFailedStop(app, note) {
  await app.record(note, "from the first session");
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  await app.record(note, "from the second session");
}

for (const stopped of [false, true]) {
  test(`recording again after a failed stop keeps both sessions (${stopped ? "stopped" : "still recording"} at quit)`, async (t) => {
    const app = await openApp(t);
    if (!app) return;
    await recordAgainAfterFailedStop(app, app.notes[0]);
    if (stopped) await app.meeting.stopRecording();
    await app.quit();
    await app.timeOut();
    closedOnlyAfterSaving(app, "from the first session", "from the second session");
  });
}

test("two stops that both failed keep both sessions", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  await recordAgainAfterFailedStop(app, app.notes[0]);
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "from the first session", "from the second session");
});

test("a failed final transcript never replaces one that changed since", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "the final words");
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  const transcript = JSON.stringify([{ text: "from another device", source: "mic" }]);
  app.db().updateNote(note.id, { transcript });
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "the final words", "from another device");
});

test("a failed final transcript the note holds after all isn't copied", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "the final words");
  let written;
  app.write = (name, [, updates]) => {
    if (name !== "updateNote") return;
    written = updates.transcript;
    throw new Error("SQLITE_BUSY");
  };
  await app.meeting.stopRecording();
  app.write = () => {};
  const named = JSON.parse(written).map((line) => ({ ...line, speakerName: "Sam" }));
  app.db().updateNote(note.id, { transcript: JSON.stringify(named) });
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "Sam");
  assert.equal(app.afterRestart().split("the final words").length, 2, "stored once");
});

test("a failed final transcript saved since with its speakers told apart isn't copied", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  const [asks, answers] = ["Could we ship the new version this week?", "Only if the tests pass."];
  await app.record(note, `${asks} ${answers}`);
  app.stopMain = () => ({ success: true, diarizationSessionId: "session" });
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  const part = { source: "mic", splitGroupId: "g", splitParentText: `${asks} ${answers}` };
  app.diarize({
    noteId: note.id,
    sessionId: "session",
    segments: [
      { ...part, text: asks, timestamp: 1, speaker: "speaker_0" },
      { ...part, text: answers, timestamp: 2, speaker: "speaker_1" },
    ],
  });
  await app.settle();
  assert.match(app.db().getNote(note.id).transcript, /speaker_1/, "main's labels were saved");
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, answers);
  assert.equal(app.afterRestart().split(answers).length, 2, "stored once");
});

test("a retry never replaces text saved while it reads the note", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, "older words");
  app.write = failOn("updateNote");
  await app.pause();
  const held = deferred();
  app.write = (name) => (name === "getNote" ? held.promise : undefined);
  await app.quit();
  await app.type(note, "newer words");
  await app.pause();
  held.resolve();
  await app.settle();
  await app.timeOut();
  closedOnlyAfterSaving(app, "newer words");
  assert.ok(!app.afterRestart().includes("older words"));
});

test("a failed save goes to a copy when nobody knows what the note held", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = (name) => {
    if (name === "updateNote" || name === "getNote") throw new Error("SQLITE_BUSY");
  };
  await app.pause();
  app.write = () => {};
  app.db().updateNote(note.id, { content: "typed on another device" });
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT, "typed on another device");
});

test("a second retry doesn't take another device's edit for the text it may replace", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  await app.pause();
  app.db().updateNote(note.id, { content: "typed on another device" });
  app.write = failOn("saveNote");
  await app.quit();
  assert.ok(asked(app), "no copy could be made");
  app.write = () => {};
  app.prompts.length = 0;
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT, "typed on another device");
});

for (const what of ["edit", "transcript"]) {
  test(`a note the user deleted stays deleted, with the ${what} it failed to save`, async (t) => {
    const app = await openApp(t, { noteCount: 2 });
    if (!app) return;
    const [note, other] = app.notes;
    if (what === "edit") {
      await app.show(note);
      await app.type(note, TEXT);
      app.write = failOn("updateNote");
      await app.pause();
    } else {
      await app.record(note, TEXT);
      app.write = failOn("updateNote");
      await app.meeting.stopRecording();
    }
    app.write = () => {};
    await app.show(other);
    app.remove(note);
    await app.quit();
    await app.timeOut();
    assert.equal(app.prompts.length, 0);
    assert.equal(app.exited, true);
    assert.ok(!app.afterRestart().includes(TEXT));
  });
}

test("a delete that fails keeps the note's unsaved edit", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  await app.pause();
  globalThis.window.electronAPI.deleteNote = async () => ({ success: false });
  await app.deleteOpenNote(note);
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, TEXT);
});

test("a final transcript nothing was written for isn't taken for saved", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "the final words");
  // Reported deleted, but its row is there, and can't be read when the recording asks.
  app.write = failOn("getNote");
  app.main.broadcastToWindows("note-deleted", { id: note.id });
  await app.settle();
  let reads = 0;
  app.write = (name) => {
    if (name === "getNote" && reads++ === 0) throw new Error("SQLITE_BUSY");
  };
  await app.meeting.stopRecording();
  app.write = () => {};
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "the final words");
});

test("deleting a later recording's note doesn't take an earlier unsaved transcript with it", async (t) => {
  const app = await openApp(t, { noteCount: 2 });
  if (!app) return;
  const [first, second] = app.notes;
  await app.record(first, "from the first meeting");
  app.write = failOn("updateNote");
  await app.meeting.stopRecording();
  app.write = () => {};
  await app.record(second, "from the second meeting");
  app.meeting.markRecordingNoteDeletedByUser(second.id);
  app.remove(second);
  await app.meeting.stopRecording();
  app.vanish(first);
  await app.quit();
  await app.timeOut();
  closedOnlyAfterSaving(app, "from the first meeting");
  assert.ok(!app.afterRestart().includes("from the second meeting"));
});

test("a stop that begins during the save is waited for", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.record(note, "spoken before Stop");
  const live = deferred();
  let writes = 0;
  app.write = (name) => (name === "updateNote" && writes++ === 0 ? live.promise : undefined);
  await app.quit();
  const main = deferred();
  app.stopMain = () => main.promise;
  const stopped = app.meeting.stopRecording();
  await new Promise((resolve) => setTimeout(resolve, 400));
  live.resolve();
  await app.settle();
  assert.deepEqual(app.shutDown(), [], "the app waits for the stop before anything ends");
  app.say("the last line");
  main.resolve({ success: true });
  await stopped;
  await app.settle();
  closedOnlyAfterSaving(app, "spoken before Stop", "the last line");
});

test("a save that hangs once the app is shutting down is asked about too", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  const sidecars = deferred();
  app.sidecars = sidecars.promise;
  await app.quit();
  await app.type(note, TEXT);
  const held = deferred();
  app.write = (name) => (name === "updateNote" ? held.promise : undefined);
  app.onPrompt = () => held.resolve();
  sidecars.resolve();
  await app.settle();
  await app.timeOut();
  assert.equal(app.prompts.length, 1);
  assert.equal(app.exited, true);
  assert.ok(app.afterRestart().includes(TEXT));
});

test("what is typed during the shutdown reaches the note files too", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  const sidecars = deferred();
  app.sidecars = sidecars.promise;
  await app.quit();
  await app.type(note, TEXT);
  sidecars.resolve();
  await app.settle();
  await app.timeOut();
  assert.equal(app.exited, true);
  assert.ok(
    app.log.lastIndexOf("ipcHandlers._noteFilesSync.flushSync") > app.log.lastIndexOf("stored"),
    "the files are written after the last save"
  );
});

test("a restart asks once, and nothing is scheduled when the user stays", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  await app.relaunch();
  await app.settle();
  assert.deepEqual([app.prompts.length, app.relaunches, app.exited], [1, 0, false]);
  assert.deepEqual(app.shutDown(), []);

  app.prompts.length = 0;
  app.answer = 1;
  await app.relaunch();
  await app.settle();
  assert.deepEqual([app.prompts.length, app.relaunches, app.exited], [1, 1, true]);
});

test("a restart with everything saved doesn't ask", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  await app.relaunch();
  await app.settle();
  assert.equal(app.relaunches, 1);
  closedOnlyAfterSaving(app, TEXT);
});

test("a loss accepted for an install that didn't happen doesn't cover a later one", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, "first");
  app.write = failOn("updateNote");
  app.answer = 1;
  await app.install(() => ({ success: false }));
  assert.equal(app.prompts.length, 1);
  app.write = () => {};
  app.prompts.length = 0;
  const sidecars = deferred();
  app.sidecars = sidecars.promise;
  await app.quit();
  assert.equal(app.prompts.length, 0, "everything was saved this time");
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  sidecars.resolve();
  await app.settle();
  assert.equal(app.prompts.length, 1);
});

test("removal from the managing workspace restarts at once, whatever isn't saved", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  assert.equal(app.wipe(), true);
  await app.settle();
  assert.deepEqual([app.prompts.length, app.relaunches, app.exited], [0, 1, true]);
});

test("an app that can't ask still closes", async (t) => {
  const app = await openApp(t);
  if (!app) return;
  const [note] = app.notes;
  await app.show(note);
  await app.type(note, TEXT);
  app.write = failOn("updateNote");
  app.onPrompt = () => {
    throw new Error("no display");
  };
  await app.quit();
  assert.equal(app.prompts.length, 1);
  assert.equal(app.exited, true);
});
