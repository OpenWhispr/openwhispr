const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// A failed row whose request lost the internet connection explains that in
// words, never as the bare network name (net::ERR_NAME_NOT_RESOLVED).

const row = (overrides = {}) => ({
  id: 1,
  timestamp: "2026-10-19T09:00:00.000Z",
  created_at: "2026-10-19T09:00:00.000Z",
  has_audio: 1,
  audio_duration_ms: 5000,
  provider: null,
  model: null,
  route_kind: null,
  client_transcription_id: "client-1",
  cloud_id: null,
  sync_status: "pending",
  deleted_at: null,
  status: "failed",
  text: "",
  raw_text: null,
  error_message: "net::ERR_NAME_NOT_RESOLVED",
  error_code: "OFFLINE",
  ...overrides,
});

async function loadTranscriptionItem(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-transcription-item-connection-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: TranscriptionItem } = await vite.ssrLoadModule(
    "/components/ui/TranscriptionItem.tsx"
  );
  return TranscriptionItem;
}

const render = (TranscriptionItem, item) =>
  renderToStaticMarkup(
    React.createElement(TranscriptionItem, { item, onCopy() {}, onDelete() {} })
  );

test("a connection failure reads as words and says the recording is kept", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);

  const kept = render(TranscriptionItem, row());
  assert.match(kept, /controlPanel\.history\.transcriptionFailed/);
  assert.match(kept, /controlPanel\.history\.failedConnectionRetry/);
  assert.doesNotMatch(kept, /net::ERR/);

  const noAudio = render(TranscriptionItem, row({ has_audio: 0 }));
  assert.match(noAudio, /controlPanel\.history\.failedConnection</);
  assert.doesNotMatch(noAudio, /failedConnectionRetry/);
});

test("a row saved before the code was recorded is recognized by its message", async (t) => {
  const TranscriptionItem = await loadTranscriptionItem(t);

  const legacy = render(TranscriptionItem, row({ error_code: null }));
  assert.match(legacy, /controlPanel\.history\.failedConnectionRetry/);
  assert.doesNotMatch(legacy, /net::ERR/);

  const other = render(TranscriptionItem, row({ error_code: null, error_message: "boom" }));
  assert.match(other, />boom</);
  assert.doesNotMatch(other, /failedConnection/);
});
