const test = require("node:test");
const assert = require("node:assert/strict");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const { createQuitSave } = require("../../src/helpers/quitSave");

test("quitSave.leave enforces single-flight ownership across concurrent exit callers", async () => {
  let releaseDialog;
  let exits = [];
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
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quitSave.needed(), true, "before-quit still sees quit as held while confirming");

  const duplicateQuit = await quitSave.leave(() => {
    exits.push("quit");
    return "quit";
  });
  assert.equal(duplicateQuit, false, "concurrent second leave does not race exit");

  releaseDialog({ response: 1 });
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
  const { holdsTranscript, labelledTranscriptHolds } = await import(
    "../../src/helpers/meetingTranscriptPersistence.ts"
  );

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
  assert.equal(
    labelledTranscriptHolds([{ text: "no" }, { text: "ok" }], shortRecorded),
    true
  );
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

  // Locked keychain blocks get-session (preventing false sign-out cleanup) but allows sign-in.
  await assert.rejects(
    () => authCtx.prepareAuthRequest({ url: "/api/auth/get-session", headers: {} }),
    { code: "AUTH_TOKEN_LOCKED" }
  );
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
  t.after(() => {
    unsub();
    authCtx.resetAuthRequestContextForTests();
  });

  scopeListener?.({ accountId: "acct-b", visibleAccountId: "acct-b" });
  assert.equal(leftCount, 1, "detects direct A -> B switch before async scope IPC resolves");
});

test("unsavedNoteWrites resets cleanly on account change and scopes settleLocalNoteSaves to target noteId", async (t) => {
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

  // Queue a failed write on note 1.
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "unsaved local" } },
    notes.get(1),
    async () => ({ result: { success: false }, kept: false, storedOnNote: false }),
    async () => false
  );
  assert.equal(mod.hasFailedNoteWrite(1), true);

  // Settling note 2 must not report note 1's failure and must pass noteId=2 to the editor flush.
  assert.equal(await mod.settleLocalNoteSaves(2), false);
  assert.deepEqual(flushedTargets, [{ noteId: 2, reason: "sync" }]);

  // Settling note 1 retries and reports true when the write still fails.
  assert.equal(await mod.settleLocalNoteSaves(1), true);

  // Account switch reset clears unsaved writes and runs reset callbacks.
  mod.resetUnsavedNoteWrites();
  assert.equal(resetFired, 1);
  assert.equal(mod.hasFailedNoteWrite(1), false);
  assert.equal(await mod.saveNoteEdits(), true);
});
