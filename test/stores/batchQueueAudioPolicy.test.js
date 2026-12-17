const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const transcription = { getApiKey: () => "", useLocalWhisper: true };
const diarization = { enabled: false, modelsReady: false, numSpeakers: null };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function setup(t) {
  const cancelled = [];
  const calls = [];
  const saved = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        cancelUploadTranscription: (id) => cancelled.push(id),
        cancelUrlDownload() {},
        deleteTempFile() {},
      },
    },
  });
  // Each transcription waits until the test settles it through `results[i]`.
  const results = [];
  globalThis.__audioPolicyBatch = {
    calls,
    saved,
    transcribe: () =>
      new Promise((resolve) => {
        results.push(resolve);
      }),
  };
  t.after(() => {
    delete globalThis.__audioPolicyBatch;
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-policy-batch-",
    mockModules: {
      "/services/fileTranscription": `export async function transcribeFileWithSpeakers(...args) { globalThis.__audioPolicyBatch.calls.push(args); return globalThis.__audioPolicyBatch.transcribe(); }`,
      "/services/uploadNotes": `export async function saveUploadNote(...args) { globalThis.__audioPolicyBatch.saved.push(args); return { success: true, note: { id: 7 } }; } export const uploadTitleFallback = () => "Audio";`,
      "/stores/settingsStore": `export const getSettings = () => ({});`,
    },
  });
  const store = await vite.ssrLoadModule("/stores/batchQueueStore.ts");
  store.addFiles([
    { name: "one.wav", path: "/tmp/one.wav", sizeBytes: 1 },
    { name: "two.wav", path: "/tmp/two.wav", sizeBytes: 1 },
  ]);
  const run = async () => {
    store.processBatchQueue({ transcription, folderId: null }, diarization);
    await flush();
  };
  const items = () =>
    store.useBatchQueueStore
      .getState()
      .queue.map(({ status, error, retryOnNextRun }) => ({ status, error, retryOnNextRun }));
  return { store, calls, run, items };
}

test("a personal Sarvam batch shows each finished piece as progress", async (t) => {
  const { store, calls } = await setup(t);
  let report;
  Object.assign(globalThis.window.electronAPI, {
    getSarvamKeyGeneration: async () => 3,
    onUploadTranscriptionProgress: (listener) => {
      report = listener;
      return () => (report = undefined);
    },
  });
  store.processBatchQueue(
    {
      transcription: { cloudTranscriptionProvider: "sarvam", getApiKey: () => "" },
      folderId: null,
    },
    diarization
  );
  await flush();
  assert.equal(calls[0][1].sarvamKeyGeneration, 3);
  report({ chunksCompleted: 1, chunksTotal: 2 });
  assert.equal(store.useBatchQueueStore.getState().queue[0].progress, 45);
});

test("Cancel all still cancels every unfinished item", async (t) => {
  const { store, run, items } = await setup(t);
  await run();
  store.cancelBatch();
  assert.deepEqual(
    items().map(({ status, error }) => ({ status, error })),
    [
      { status: "error", error: "batchCancelled" },
      { status: "error", error: "batchCancelled" },
    ]
  );
});
