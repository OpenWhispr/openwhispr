const test = require("node:test");
const assert = require("node:assert/strict");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const { createQuitSave } = require("../../src/helpers/quitSave");

test("quitSave.leave enforces single-flight ownership across concurrent exit callers", async () => {
  let releaseDialog;
  const exits = [];
  const quitSave = createQuitSave({
    getPage: () => ({
      isVisible: () => true,
      isMinimized: () => false,
      webContents: {
        isCrashed: () => false,
        isLoadingMainFrame: () => false,
        executeJavaScript: async () => false,
      },
    }),
    canSave: () => true,
    showMessageBox: () => new Promise((resolve) => (releaseDialog = resolve)),
    t: (key) => key,
    onStay: () => {},
  });

  const installLeave = quitSave.leave(() => {
    exits.push("install");
    return "installed";
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quitSave.needed(), true, "before-quit still sees quit as held while confirming");

    const duplicateQuit = await quitSave.leave(() => {
      exits.push("quit");
      return "quit";
    });
    assert.equal(duplicateQuit, false, "concurrent second leave does not race exit");
  } finally {
    releaseDialog?.({ response: 1 });
  }
  assert.equal(await installLeave, "installed");
  assert.deepEqual(exits, ["install"]);
});

test("quitSave.finish uses retryDetail copy instead of keep-open copy and tolerates non-Error rejections", async () => {
  const prompts = [];
  let attempt = 0;
  const quitSave = createQuitSave({
    getPage: () => ({
      isVisible: () => true,
      isMinimized: () => false,
      webContents: {
        isCrashed: () => false,
        isLoadingMainFrame: () => false,
        executeJavaScript: async () => {
          attempt += 1;
          if (attempt === 1) throw "string rejection";
          return true;
        },
      },
    }),
    canSave: () => true,
    showMessageBox: async (_win, options) => {
      prompts.push(options);
      return { response: 0 };
    },
    t: (key) => key,
    onStay: () => {},
  });

  await quitSave.finish(false);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].detail, "dialog.unsavedChanges.retryDetail");
  assert.deepEqual(prompts[0].buttons, ["common.retry", "dialog.unsavedChanges.quit"]);
});

test("holdsTranscript matches live epoch-ms against diarized relative seconds and respects multiplicity", async () => {
  const { holdsTranscript, labelledTranscriptHolds } =
    await import("../../src/helpers/meetingTranscriptPersistence.ts");

  const live = JSON.stringify([
    { text: "Hello there", source: "mic", timestamp: 1735000001000 },
    { text: "Yes", source: "system", timestamp: 1735000005000 },
    { text: "Yes", source: "system", timestamp: 1735000009000 },
  ]);
  const diarizedAll = JSON.stringify([
    { text: "Hello there", source: "mic", speaker: "Alice", timestamp: 1.2 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 5.1 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 9.0 },
  ]);
  const diarizedMissingOne = JSON.stringify([
    { text: "Hello there", source: "mic", speaker: "Alice", timestamp: 1.2 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 5.1 },
  ]);

  assert.equal(holdsTranscript(diarizedAll, live), true);
  assert.equal(holdsTranscript(diarizedMissingOne, live), false);

  // Short utterances must not match as substrings inside longer words.
  const shortRecorded = JSON.stringify([
    { text: "no", source: "mic", timestamp: 1735000001000 },
    { text: "ok", source: "system", timestamp: 1735000002000 },
  ]);
  assert.equal(
    labelledTranscriptHolds([{ text: "another book was opened" }], shortRecorded),
    false
  );
  assert.equal(labelledTranscriptHolds([{ text: "no" }, { text: "ok" }], shortRecorded), true);
});

test("subscribeAccountLeft seeds baseline synchronously and prepareAuthRequest fences locked get-session", async (t) => {
  let scopeListener = null;
  let tokenState = { token: null, generation: 1, locked: true };
  installBrowserGlobals(t, {
    window: {
      location: { origin: "https://app.openwhispr.local" },
      electronAPI: {
        authGetTokenState: async () => tokenState,
        onAuthTokenStateChanged: () => () => {},
        getDatabaseAccountScope: () => new Promise(() => {}),
        onDatabaseAccountScopeChanged: (cb) => {
          scopeListener = cb;
          return () => {
            scopeListener = null;
          };
        },
      },
    },
  });

  const authCtx = await import("../../src/lib/authRequestContext.ts");
  t.after(() => authCtx.resetAuthRequestContextForTests());

  // Locked keychain blocks get-session (preventing false sign-out cleanup) but allows sign-in.
  await assert.rejects(
    () => authCtx.prepareAuthRequest({ url: "/api/auth/get-session", headers: {} }),
    { code: "AUTH_TOKEN_LOCKED" }
  );
  assert.equal(await authCtx.isSignedOutGeneration(1), false);
  const signInReq = await authCtx.prepareAuthRequest({
    url: "/api/auth/sign-in/email",
    headers: {},
  });
  assert.equal(new Headers(signInReq.headers).get("Authorization"), null);

  // Seed a resolved session for Account A via get-session, then fire direct A -> B switch
  // while getDatabaseAccountScope() has not resolved yet.
  tokenState = { token: "tok-a", generation: 2 };
  const sessionReq = await authCtx.prepareAuthRequest({
    url: "/api/auth/get-session",
    headers: {},
  });
  await authCtx.handleAuthRequestSuccess({
    request: sessionReq,
    response: new Response(null, { status: 200 }),
    data: { session: { id: "sess-a" }, user: { id: "acct-a" } },
  });
  let leftCount = 0;
  const unsub = authCtx.subscribeAccountLeft(() => {
    leftCount += 1;
  });
  t.after(unsub);

  scopeListener?.({ accountId: "acct-b", visibleAccountId: "acct-b" });
  assert.equal(leftCount, 1, "detects direct A -> B switch before async scope IPC resolves");
});

test("unsavedNoteWrites resets cleanly, normalizes clear_fields in lastSaved, and scopes retries", async (t) => {
  const notes = new Map([
    [1, { id: 1, title: "One", content: "orig", enhanced_content: null, deleted_at: null }],
    [2, { id: 2, title: "Two", content: "orig2", enhanced_content: null, deleted_at: null }],
  ]);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNote: async (id) => notes.get(id) ?? null,
      },
    },
  });

  const mod = await import("../../src/lib/unsavedNoteWrites.ts");
  let resetFired = 0;
  const unregisterReset = mod.registerUnsavedWritesReset(() => {
    resetFired += 1;
  });
  const flushedTargets = [];
  mod.setNoteEditorFlush((noteId, reason) => {
    flushedTargets.push({ noteId, reason });
  });
  t.after(() => {
    unregisterReset();
    mod.setNoteEditorFlush(null);
    mod.resetUnsavedNoteWrites();
  });

  // Queue a failed write on note 1 and count actual send/retry invocations.
  let sendAttempts = 0;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "unsaved local" } },
    notes.get(1),
    async () => {
      sendAttempts += 1;
      return { result: { success: false }, kept: false, storedOnNote: false };
    },
    async () => false
  );
  assert.equal(sendAttempts, 1);
  assert.equal(mod.hasFailedNoteWrite(1), true);

  // Settling note 2 must not retry note 1 or report note 1's failure.
  assert.equal(await mod.settleLocalNoteSaves(2), false);
  assert.equal(sendAttempts, 1);
  assert.deepEqual(flushedTargets, [{ noteId: 2, reason: "sync" }]);

  // Settling note 1 retries note 1 once and reports true when the write still fails.
  assert.equal(await mod.settleLocalNoteSaves(1), true);
  assert.equal(sendAttempts, 2);

  // Clearing content then saving non-empty content must not retain stale clear_fields in lastSaved.
  mod.resetUnsavedNoteWrites();
  assert.equal(resetFired, 1);
  mod.recordNoteSaved(1, { title: "One", content: "", clear_fields: ["content"] });
  mod.recordNoteSaved(1, { title: "One", content: "Hello" });
  let copied = 0;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "Hello world" } },
    { title: "One", content: "Hello", enhanced_content: null },
    async () => ({ result: { success: false }, kept: false, storedOnNote: false }),
    async () => {
      copied += 1;
      return true;
    }
  );
  // Another device cleared content to "": changedSince must detect the change (not match stale "").
  notes.set(1, { id: 1, title: "One", content: "", enhanced_content: null, deleted_at: null });
  assert.equal(await mod.saveNoteEdits(), true);
  assert.equal(copied, 1, "stale clear_fields in lastSaved must not hide a remote clear");

  // Account switch reset clears unsaved writes and runs reset callbacks.
  mod.resetUnsavedNoteWrites();
  assert.equal(resetFired, 2);
  assert.equal(mod.hasFailedNoteWrite(1), false);
  assert.equal(await mod.saveNoteEdits(), true);
});

test("an edit kept apart outlives Refresh, drops on delete, and retries on reopen or later saves", async (t) => {
  const changed = { id: 1, title: "One", content: "newer", enhanced_content: null };
  let storedNote = { ...changed, deleted_at: null };
  installBrowserGlobals(t, {
    window: { electronAPI: { getNote: async () => storedNote } },
  });
  const mod = await import("../../src/lib/unsavedNoteWrites.ts");
  mod.resetUnsavedNoteWrites();
  t.after(() => mod.resetUnsavedNoteWrites());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  let canStore = false;
  let copyAttempts = 0;
  const copied = [];
  const send = async () => ({ result: null, kept: canStore, storedOnNote: canStore });
  const copy = async ({ updates }) => {
    copyAttempts += 1;
    if (canStore) copied.push(updates.content);
    return canStore;
  };
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "typed" } },
    { title: "One", content: "old", enhanced_content: null },
    send,
    copy
  );
  // The editor takes the newer text; the first copy attempt runs and fails.
  assert.equal(mod.withUnsavedEdits(changed).content, "newer");
  await settle();
  assert.equal(copyAttempts, 1);
  assert.deepEqual(copied, []);

  // A visible failed edit on the same note is dropped by Refresh, while the apart edit survives.
  await mod.sendNoteWrite({ noteId: 1, updates: { content: "visible" } }, changed, send, copy);
  assert.equal(mod.hasFailedNoteWrite(1), true);
  mod.dropUnsavedNoteWrites(1, mod.TEXT_FIELDS);
  assert.equal(mod.hasFailedNoteWrite(1), false);
  assert.deepEqual(copied, []);

  // A save that did not store on the note (e.g. AUTH_CONTEXT_CHANGED) must not retry copies.
  canStore = true;
  await mod.sendNoteWrite(
    { noteId: 2, updates: { content: "blocked" } },
    null,
    async () => ({ result: null, kept: true, storedOnNote: false }),
    copy
  );
  await settle();
  assert.deepEqual(copied, []);

  // Reopening the note retries an already-apart failed edit.
  assert.equal(mod.withUnsavedEdits(changed).content, "newer");
  await settle();
  assert.deepEqual(copied, ["typed"]);
  assert.equal(await mod.saveNoteEdits(), true);
  assert.deepEqual(copied, ["typed"], "copied once");

  // Deleting the note (no savedFields) drops apart edits too.
  canStore = false;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "before-delete" } },
    { title: "One", content: "old", enhanced_content: null },
    send,
    copy
  );
  mod.withUnsavedEdits(changed);
  await settle();
  mod.dropUnsavedNoteWrites(1);
  canStore = true;
  await mod.sendNoteWrite({ noteId: 2, updates: { content: "other" } }, null, send, copy);
  await settle();
  assert.deepEqual(copied, ["typed"], "deleted note's apart edit is not copied");
});

test("apart edits never route back to send after remote deletion, retry marks changedSince apart, and vanished rescues retry on later saves", async (t) => {
  const changed = { id: 1, title: "One", content: "v1", enhanced_content: null };
  let storedNote = { ...changed, deleted_at: null };
  installBrowserGlobals(t, {
    window: { electronAPI: { getNote: async () => storedNote } },
  });
  const mod = await import("../../src/lib/unsavedNoteWrites.ts");
  mod.resetUnsavedNoteWrites();
  const detachedFailures = [];
  const unregisterFailure = mod.registerDetachedSaveFailureHandler((text) =>
    detachedFailures.push(text)
  );
  t.after(() => {
    unregisterFailure();
    mod.resetUnsavedNoteWrites();
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  // 1. Apart edit + remote deletion must still call copy, never send (which could clobber a newer rescued copy).
  let sendCalls = 0;
  let copyCalls = 0;
  let canCopy = false;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "edit A" } },
    { title: "One", content: "v0", enhanced_content: null },
    async () => {
      sendCalls += 1;
      return { result: null, kept: false, storedOnNote: false };
    },
    async () => {
      copyCalls += 1;
      return canCopy;
    }
  );
  assert.equal(sendCalls, 1);
  mod.withUnsavedEdits(changed);
  await settle();
  assert.equal(copyCalls, 1);

  // While still failing at quit, the detached failure handler receives the hidden text.
  assert.equal(await mod.saveNoteEdits(), false);
  assert.deepEqual(detachedFailures, ["edit A"]);

  // Note 1 is later deleted remotely; saving note 2 retries via copy, NOT send.
  storedNote = null;
  canCopy = true;
  await mod.sendNoteWrite(
    { noteId: 2, updates: { content: "other" } },
    null,
    async () => ({ result: null, kept: true, storedOnNote: true }),
    async () => true
  );
  await settle();
  assert.equal(sendCalls, 1, "apart edit must not re-enter send after remote deletion");
  assert.equal(copyCalls, 3, "initial failed copy + quit retry + later save retry");
  assert.equal(await mod.saveNoteEdits(), true);

  // 2. retry() detecting changedSince marks the entry apart so later saves retry its copy.
  mod.resetUnsavedNoteWrites();
  storedNote = { ...changed, deleted_at: null };
  let copy2 = 0;
  let canCopy2 = false;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "local" } },
    { title: "One", content: "v0", enhanced_content: null },
    async () => ({ result: null, kept: false, storedOnNote: false }),
    async () => {
      copy2 += 1;
      return canCopy2;
    }
  );
  assert.equal(await mod.flushNoteWrites(1), true, "editor-visible writes settle once moved apart");
  assert.equal(copy2, 1);
  assert.equal(mod.hasActiveUnsavedWrites(1), false, "marked apart after changedSince retry");
  canCopy2 = true;
  await mod.sendNoteWrite(
    { noteId: 2, updates: { content: "note2" } },
    null,
    async () => ({ result: null, kept: true, storedOnNote: true }),
    async () => true
  );
  await settle();
  assert.equal(copy2, 2, "later save retries copy marked apart during retry()");
  assert.equal(await mod.saveNoteEdits(), true);

  // 3. A failed vanished-note rescue is retried via send when another note saves.
  mod.resetUnsavedNoteWrites();
  storedNote = null;
  let vanishAttempts = 0;
  let canRescue = false;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "vanished edit" } },
    { title: "One", content: "v0", enhanced_content: null },
    async () => {
      vanishAttempts += 1;
      return { result: null, kept: canRescue, storedOnNote: false, vanished: !canRescue };
    },
    async () => false
  );
  assert.equal(vanishAttempts, 1);
  assert.equal(mod.hasActiveUnsavedWrites(1), false);
  canRescue = true;
  await mod.sendNoteWrite(
    { noteId: 2, updates: { content: "note2" } },
    null,
    async () => ({ result: null, kept: true, storedOnNote: true }),
    async () => true
  );
  await settle();
  assert.equal(vanishAttempts, 2, "later save retries failed vanished-note rescue");
  assert.equal(await mod.saveNoteEdits(), true);
});
