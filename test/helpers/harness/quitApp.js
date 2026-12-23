// The quit path end to end, without Electron: the real notes view and recording store in a
// fake page, main.js's own quit code, and a real SQLite file that is reopened as a restart
// would. Writes can be held, refused or failed at the point where they reach main.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createDb } = require("./db");
const { readSource } = require("./sourceText");
const DatabaseManager = require("../../../src/helpers/database.js");
const {
  createQuitSave,
  SAVE_LIMIT_MS,
  FINAL_SAVE_LIMIT_MS,
} = require("../../../src/helpers/quitSave.js");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
  installMicCaptureGlobals,
} = require("../../lib/rendererTestHarness");

const MOCKS = {
  "/ui/useToast": `const toast = () => "1"; export const useToast = () => ({ toast, dismiss() {} });`,
  "/icons": `export const Plus = () => null; export const Sparkles = () => null;`,
  "./NoteEditor": `export default (props) => { globalThis.__editor = props; return null; };`,
  "./SpacesTree": `export default () => null;`,
  "/overview/ContainerOverview": `export const ContainerOverview = () => null;`,
  "./NotesStructureIntroDialog": `export default () => null;`,
  "./ActionManagerDialog": `export default () => null;`,
  "./AddNotesToFolderDialog": `export default () => null;`,
  "/hooks/useActionProcessing": `export const useActionProcessing = () => ({ state: "idle", actionName: null, runAction() {} });`,
  "/stores/actionStore": `export const getActionName = (action) => action.name;`,
  "/hooks/useTeamSpacesCapability": `export const useTeamSpacesCapability = () => false;`,
  "/useAuth": `export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });`,
  "/hooks/useSpaceRoster": `export const fetchSpaceRoster = async () => [];`,
  "/stores/deviceNotesStore": `export const useDeviceNotesStore = (select) => select({ viewNoteId: null });`,
  "/stores/noteStore": `
    const note = () => globalThis.__openNote;
    export const setActiveNoteId = () => {};
    export const useActiveNoteId = () => note()?.id ?? null;
    export const useActiveNote = () => note();
    export const useNotes = () => [];
    export const useSpaces = () => [];
    export const getSpacesValue = () => [];
    export const useFolders = () => [];
    export const useActiveFolderId = () => null;
    export const useActiveContext = () => null;
    export const useIsTreeLoading = () => false;
    export const initializeNotes = async () => {};
    export const initializeNotesTree = async () => {};
    export const loadFolders = async () => {};
    export const setActiveContext = () => {};
    export const revealContainer = () => {};
    export const openNote = () => {};
    export const wasNoteDeletedHere = () => false;
    export const createFolder = async () => ({ success: false });
    export const getNoteFromStore = () => note();
    export const markNoteEdited = () => {};`,
};

const QUIT_NULLS = [
  "registryLoader",
  "disposeRegistryIpc",
  "wakeRewarmTimer",
  "whisperManager",
  "authBridgeServer",
  "cliBridge",
  "hotkeyManager",
  "globeKeyManager",
  "windowsKeyManager",
  "linuxKeyManager",
  "meetingDetectionEngine",
  "googleCalendarManager",
  "microsoftCalendarManager",
  "appleCalendarManager",
  "calendarReminderScheduler",
  "audioTapManager",
  "linuxPortalAudioManager",
  "windowsLoopbackAudioManager",
  "meetingAecManager",
  "textEditMonitor",
  "managedDevicePolicy",
];

const turn = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (turns = 30) => {
  for (let i = 0; i < turns; i++) await turn();
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

/** `write(channel, args)` may return a promise to hold a call, throw, or return `{ answer }`. */
async function openApp(t, { noteCount = 1, write = () => {} } = {}) {
  let db = createDb(t);
  if (!db) return null;
  const app = { exited: false, prompts: [], shown: 0, answer: 0, write };
  const notes = Array.from(
    { length: noteCount },
    (_, i) => db.saveNote(`Note ${i + 1}`, "before", "personal").note
  );
  const call =
    (channel, run) =>
    async (...args) => {
      const gate = await app.write(channel, args);
      // The process is gone once main exits: nothing later reaches the disk.
      if (app.exited) return new Promise(() => {});
      return gate?.answer ?? run(...args);
    };
  const listeners = {};
  const listen = (name) => (callback) => {
    listeners[name] = callback;
    return () => {};
  };
  const none = () => () => {};
  const guard = { accountId: null, authGeneration: 1 };
  const api = {
    getNote: call("getNote", (id) => db.getNote(id)),
    updateNote: call("updateNote", (id, updates) => db.updateNote(id, updates)),
    saveNote: call("saveNote", (...args) => db.saveNote(...args)),
    getNoteWriteGuard: async () => guard,
    getSpaces: async () => db.getSpaces(),
    discardNoteUndo: async () => {},
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    meetingTranscriptionStart: async () => ({
      success: true,
      systemAudioMode: "native",
      systemAudioStrategy: "native",
    }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => app.stopMain?.() ?? { success: true },
    meetingTranscriptionSend: () => {},
    onMeetingTranscriptionSegment: listen("segment"),
    onNoteDeleted: listen("noteDeleted"),
    onNoteSynced: none,
    onMeetingSpeakerIdentified: none,
    onMeetingSpeakersMerged: none,
    onMeetingSessionSpeakerConfigUpdated: none,
    onMeetingTranscriptionError: none,
    onMeetingTranscriptionFatalError: none,
    onMeetingSystemAudioSilent: none,
    onMeetingDiarizationComplete: listen("diarized"),
  };
  // The page's one-second save delay, fired by the test.
  const pageTimers = new Map();
  // Main's time limits, which run out only when the test says so.
  const mainTimers = new Map();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const unload = new Set();
  let root;
  // Before the fake page's own teardown, which takes the window away.
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    delete globalThis.__editor;
    delete globalThis.__openNote;
  });
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      setTimeout: (...args) => globalThis.setTimeout(...args),
      addEventListener: (type, listener) => type === "beforeunload" && unload.add(listener),
      removeEventListener: (type, listener) => type === "beforeunload" && unload.delete(listener),
    },
  });
  globalThis.setTimeout = (callback, ms, ...args) => {
    const held = {
      1000: pageTimers,
      [SAVE_LIMIT_MS]: mainTimers,
      [FINAL_SAVE_LIMIT_MS]: mainTimers,
    }[ms];
    if (!held) return realSetTimeout(callback, ms, ...args);
    const key = { hasRef: () => true, ref() {}, unref() {} };
    held.set(key, callback);
    return key;
  };
  globalThis.clearTimeout = (key) => {
    if (!pageTimers.delete(key) && !mainTimers.delete(key)) realClearTimeout(key);
  };
  const container = installHostDom(t);
  const page = globalThis.window;
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-quit-",
    mockModules: MOCKS,
  });
  const { default: PersonalNotesView } = await vite.ssrLoadModule(
    "/components/notes/PersonalNotesView.tsx"
  );
  const meeting = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  root = createRoot(container);
  const render = () => React.act(async () => root.render(React.createElement(PersonalNotesView)));

  const source = readSource("main.js");
  const quitCode = source.slice(
    source.indexOf("  let isShuttingDown = false;"),
    source.indexOf("\n}\n\nfunction performSyncTeardown")
  );
  const wiring = source.slice(
    source.indexOf("const isLiveWindow ="),
    source.indexOf("// Ensure macOS menus use the proper casing")
  );
  const callbacks = new Map();
  const context = {
    require: () => ({ close() {} }),
    app: {
      on: (event, callback) => callbacks.set(event, callback),
      quit: () => quit(),
      exit: () => {
        app.exited = true;
        db.db.close();
      },
    },
    createQuitSave,
    dialog: {
      showMessageBox: async (...args) => {
        app.prompts.push(args.at(-1));
        app.onPrompt?.();
        return { response: app.answer };
      },
    },
    i18nMain: { t: (key) => key },
    debugLogger: { warn() {}, error() {}, info() {}, debug() {} },
    ipcHandlers: {
      databaseManager: {
        get db() {
          return db.db;
        },
      },
      _noteFilesSync: { flushSync() {} },
      _cleanupTextEditMonitor() {},
    },
    sidecarRegistry: { shutdownAll: async () => app.sidecars },
    meetingAuditLog: { closeOpenSession: async () => {} },
    updateManager: { isQuittingForUpdate: false, cleanup() {} },
    windowManager: {
      showControlPanel: () => app.shown++,
      controlPanelWindow: {
        isDestroyed: () => false,
        isVisible: () => true,
        webContents: {
          isCrashed: () => false,
          isLoadingMainFrame: () => false,
          executeJavaScript: async (script) => vm.runInNewContext(script, { window: page }),
        },
      },
    },
    setTimeout: (callback) => mainTimers.set({}, callback),
    clearTimeout() {},
    globalShortcut: { unregisterAll() {} },
    clearPendingNoteDeepLink() {},
  };
  for (const name of QUIT_NULLS) context[name] = null;
  vm.runInNewContext(
    `${wiring}\nglobalThis.saveBeforeInstall = () => quitSave.confirm();\n${quitCode}\n${source.slice(source.indexOf("function performSyncTeardown()"))}`,
    context
  );

  const quit = () => callbacks.get("before-quit")({ preventDefault() {} });

  return Object.assign(app, {
    notes,
    meeting,
    main: context,
    saveBeforeInstall: () => context.saveBeforeInstall(),
    settle,
    db: () => db,
    async show(note) {
      globalThis.__openNote = note && db.getNote(note.id);
      await render();
      await settle();
    },
    type: (note, text) => React.act(async () => globalThis.__editor.onContentChange(note.id, text)),
    // The second passes: the delayed saves run.
    async pause() {
      const due = [...pageTimers.values()];
      pageTimers.clear();
      await React.act(async () => {
        // Not awaited: a test may be holding the write.
        for (const run of due) void run();
      });
      await settle();
    },
    async leaveNotes() {
      await React.act(async () => root.unmount());
      root = null;
      await settle();
    },
    async record(note, line) {
      assert.equal(
        await meeting.startRecording({
          noteId: note.id,
          noteTitle: note.title,
          folderId: null,
          autoEndEligible: true,
        }),
        true
      );
      await settle();
      app.say(line);
    },
    say: (text) => listeners.segment({ text, source: "mic", type: "final", timestamp: Date.now() }),
    // Deleted on another device: main has the tombstone, and this page may have heard.
    vanish(note, { heard = true } = {}) {
      db.db.prepare("UPDATE notes SET deleted_at = datetime('now') WHERE id = ?").run(note.id);
      if (heard) listeners.noteDeleted({ id: note.id });
    },
    async quit() {
      quit();
      await settle();
    },
    // Every time limit main set runs out.
    async timeOut() {
      for (let i = 0; i < 3; i++) {
        const due = [...mainTimers.values()];
        mainTimers.clear();
        for (const run of due) run();
        await settle();
      }
    },
    unload: () => [...unload].forEach((listener) => listener({ type: "beforeunload" })),
    /** Every note's stored text after the app is started again. */
    afterRestart() {
      if (db.db.open) db.db.close();
      db = new DatabaseManager();
      return db.db
        .prepare("SELECT content, enhanced_content, transcript FROM notes WHERE deleted_at IS NULL")
        .all()
        .map((row) => Object.values(row).filter(Boolean).join("\n"))
        .join("\n");
    },
  });
}

module.exports = { openApp, deferred, settle };
