const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

// Signing out clears main's account scope the moment the token is cleared, so
// a live meeting's note is out of reach from then on: neither its later saves
// nor the reload's beforeunload flush can write it. Sign out (useSignOut) and the
// invitation's account switch end the meeting first, and the stop writes the
// final transcript. (Account deletion deletes the note, so it has nothing to save.)
// Exercise the actual callbacks without loading their components.
function extractFunction(relativePath, name) {
  const filename = path.join(__dirname, relativePath);
  const source = ts.createSourceFile(
    filename,
    fs.readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let code;
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === name &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(source) === "useCallback"
    ) {
      code = `const ${name} = ${node.initializer.arguments[0].getText(source)};`;
    } else if (ts.isFunctionDeclaration(node) && node.name?.getText(source) === name) {
      code = node.getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(code, `${relativePath} must define ${name}`);
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    .outputText;
}

function createContext(calls) {
  return {
    // Resolves on a later tick, so the order below also proves it is awaited.
    stopRecording: (_sessionId, reason) =>
      new Promise((resolve) => {
        setTimeout(() => {
          calls.push(`meeting stopped: ${reason}`);
          resolve({ diarizationSessionId: null, stopped: true });
        }, 0);
      }),
    saveNoteEdits: async () => true,
    saveTranscriptsBeforeQuit: async () => true,
    resetUnsavedNoteWrites: () => {},
    setTimeout,
    clearTimeout,
    syncService: {
      purgeTeamSpacesForSignOut: async () => {
        calls.push("team spaces purged");
      },
    },
    signOut: async () => {
      calls.push("signed out");
    },
    window: { location: { reload: () => calls.push("reloaded") } },
    setIsSigningOut: () => {},
    resetChatForAccountChange: () => calls.push("chat reset"),
    logger: { error: (message) => calls.push(`error: ${message}`) },
    showAlertDialog: () => calls.push("alert"),
    t: (key) => key,
    token: "invite-token",
    storePendingInvitationToken: () => calls.push("invitation kept"),
  };
}

test("sign-out ends a live meeting before the account scope is cleared", async () => {
  const calls = [];
  const performSignOut = vm.runInNewContext(
    `${extractFunction("../../src/hooks/useSignOut.ts", "performSignOut")}\nperformSignOut;`,
    createContext(calls)
  );

  await performSignOut();

  assert.deepEqual(calls, [
    "chat reset",
    "meeting stopped: account-change",
    "team spaces purged",
    "signed out",
    "reloaded",
  ]);
});

test("sign-out asks for confirmation when unsaved note edits fail to save", async () => {
  const calls = [];
  let confirmOptions = null;
  const context = {
    ...createContext(calls),
    saveNoteEdits: async () => false,
    showConfirmDialog: (options) => {
      confirmOptions = options;
      calls.push(`confirm: ${options.title}`);
    },
  };
  const performSignOut = vm.runInNewContext(
    `${extractFunction("../../src/hooks/useSignOut.ts", "performSignOut")}\nperformSignOut;`,
    context
  );

  await performSignOut();

  assert.deepEqual(calls, [
    "chat reset",
    "meeting stopped: account-change",
    "confirm: dialog.unsavedChanges.message",
  ]);
  assert.equal(confirmOptions.confirmText, "settingsPage.account.signOut.signOutAnyway");
  assert.equal(confirmOptions.description, "settingsPage.account.signOut.unsavedDescription");

  // Confirming "Sign Out Anyway" proceeds past the failed save.
  confirmOptions.onConfirm();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls.includes("signed out"));
  assert.ok(calls.includes("reloaded"));
});

test("sign-out asks first only when it would end a meeting recording", () => {
  const requestSignOutWhile = (isRecording) => {
    const calls = [];
    const requestSignOut = vm.runInNewContext(
      `${extractFunction("../../src/hooks/useSignOut.ts", "requestSignOut")}\nrequestSignOut;`,
      {
        useMeetingRecordingStore: { getState: () => ({ isRecording }) },
        performSignOut: async () => calls.push("signed out"),
        showConfirmDialog: (options) => {
          assert.equal(options.cancelText, "Abbrechen");
          calls.push(`asked: ${options.title}`);
          options.onConfirm();
        },
        t: (key) => (key === "common.cancel" ? "Abbrechen" : key),
      }
    );
    requestSignOut();
    return calls;
  };

  assert.deepEqual(requestSignOutWhile(false), ["signed out"]);
  assert.deepEqual(requestSignOutWhile(true), [
    "asked: settingsPage.account.signOut.endMeetingTitle",
    "signed out",
  ]);
});

test("switching account from an invitation ends a live meeting before signing out", async () => {
  const calls = [];
  const handleSwitchAccount = vm.runInNewContext(
    `${extractFunction(
      "../../src/components/AcceptInvitationModal.tsx",
      "handleSwitchAccount"
    )}\nhandleSwitchAccount;`,
    createContext(calls)
  );

  await handleSwitchAccount();

  assert.deepEqual(calls, [
    "chat reset",
    "invitation kept",
    "meeting stopped: account-change",
    "team spaces purged",
    "signed out",
  ]);
});

test("auth sign-out closes the activation stream while its credential is still valid", async () => {
  const calls = [];
  const signOut = vm.runInNewContext(
    `${extractFunction("../../src/lib/auth.ts", "signOut").replace(/^export /, "")}\nsignOut;`,
    {
      credentialAccountCache: {},
      window: {
        electronAPI: {
          closeActivationStream: async () => calls.push("activation closed"),
          authClearSession: async () => calls.push("local cleared"),
        },
      },
      authClient: { signOut: async () => calls.push("remote revoked") },
      markSignedOutState: () => calls.push("signed out"),
    }
  );
  await signOut();
  assert.deepEqual(calls, ["activation closed", "remote revoked", "local cleared", "signed out"]);
});

test("sign-out after deletion only clears the departing session", async () => {
  const calls = [];
  let current = true;
  const signOut = vm.runInNewContext(
    `${extractFunction("../../src/lib/auth.ts", "signOutDeletedAccount").replace(/^export /, "")}\nsignOutDeletedAccount;`,
    {
      credentialAccountCache: {},
      window: {
        electronAPI: {
          authClearSession: async (generation) => {
            calls.push(generation);
            return { success: true, tokenState: { generation: generation + 1, token: null } };
          },
        },
      },
      isSignedOutGeneration: async (generation) => current && generation === 8,
      markSignedOutState: () => calls.push("signed out"),
    }
  );
  assert.equal((await signOut(7)).authGeneration, 8);
  current = false;
  await assert.rejects(signOut(7));
  assert.deepEqual(calls, [7, "signed out", 7]);
});

test("an open delete confirmation cannot follow another sign-in", async () => {
  const calls = [];
  let generation = 7;
  const context = vm.createContext({
    user: { id: "first" },
    deletionGeneration: { current: null },
    getBoundSessionGeneration: () => generation,
    getValidatedAuthGeneration: () => generation,
    setEraseDeviceData() {},
    setIsDeleteAccountDialogOpen() {},
    showAlertDialog: () => calls.push("refused"),
    t: (key) => key,
  });
  const settings = "../../src/components/SettingsPage.tsx";
  vm.runInContext(
    extractFunction(settings, "handleDeleteAccount") + "\nhandleDeleteAccount();",
    context
  );
  generation++;
  context.user = { id: "replacement" };
  await vm.runInContext(
    extractFunction(settings, "confirmDeleteAccount") + "\nconfirmDeleteAccount();",
    context
  );
  assert.deepEqual(calls, ["refused"]);
});
