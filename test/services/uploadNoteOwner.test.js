const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// A title can take seconds to generate, long enough for the account to change before the save.
test("an upload's note is refused for another account, and a guest's is not guarded", async (t) => {
  const { window } = installBrowserGlobals(t);
  const saves = [];
  window.electronAPI.saveNote = async (...args) => {
    saves.push(args);
    return { success: true, note: { id: 1 } };
  };
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-upload-note-owner-" });
  const { saveUploadNote } = await vite.ssrLoadModule("/services/uploadNotes.ts");
  const upload = {
    title: "Title",
    text: "Words",
    sourceName: "a.wav",
    folderId: null,
    diarization: { enabled: false, localModelsReady: false, numSpeakers: null },
  };
  await saveUploadNote({ ...upload, writeGuard: { accountId: "account-a", authGeneration: 4 } });
  await saveUploadNote({ ...upload, writeGuard: { accountId: null, authGeneration: 4 } });
  assert.deepEqual(
    saves.map((args) => args[8]),
    // A same-account token renewal during a long upload still saves.
    [{ accountId: "account-a", authGeneration: 4, allowTokenRotation: true }, undefined]
  );
});
