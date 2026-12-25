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

test("an edit kept apart outlives Refresh, and its copy is tried again once notes can be stored", async (t) => {
  const changed = { id: 1, title: "One", content: "newer", enhanced_content: null };
  installBrowserGlobals(t, {
    window: { electronAPI: { getNote: async () => ({ ...changed, deleted_at: null }) } },
  });
  const mod = await import("../../src/lib/unsavedNoteWrites.ts");
  mod.resetUnsavedNoteWrites();
  t.after(() => mod.resetUnsavedNoteWrites());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  let canStore = false;
  const copied = [];
  const send = async () => ({ result: null, kept: canStore });
  const copy = async ({ updates }) => {
    if (canStore) copied.push(updates.content);
    return canStore;
  };
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "typed" } },
    { title: "One", content: "old", enhanced_content: null },
    send,
    copy
  );
  // The editor takes the newer text; the copy fails too.
  assert.equal(mod.withUnsavedEdits(changed).content, "newer");
  await settle();

  // What the conflict banner's Refresh discards.
  mod.dropUnsavedNoteWrites(1, mod.TEXT_FIELDS);
  assert.deepEqual(copied, []);

  canStore = true;
  await mod.sendNoteWrite({ noteId: 2, updates: { content: "other" } }, null, send, copy);
  await settle();
  assert.deepEqual(copied, ["typed"]);
  assert.equal(await mod.saveNoteEdits(), true);
  assert.deepEqual(copied, ["typed"], "copied once");
});
