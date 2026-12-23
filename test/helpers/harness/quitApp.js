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
  isSavingBeforeQuit,
  SAVE_LIMIT_MS,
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
  "./SpacesTree": `export default (props) => { globalThis.__tree = props; return null; };`,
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

// What a shutdown stops. Each call on one is logged, so nothing can be stopped early unnoticed.
const SHUT_DOWN = [
  "registryLoader",
  "disposeRegistryIpc",
  "whisperManager",
  "authBridgeServer",
  "cliBridge",
  "hotkeyManager",
  "globalShortcut",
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
  "meetingAuditLog",
  "clearPendingNoteDeepLink",
];

// Anything read from it can be called, which logs the path called; `own` answers first.
function recorder(log, path, own = {}) {
  return new Proxy(function () {}, {
    get(_, key) {
      if (key in own) return own[key];
      return key === "then" || typeof key === "symbol"
        ? undefined
        : recorder(log, `${path}.${key}`);
    },
    set: (_, key, value) => Reflect.set(own, key, value),
    apply() {
      log.push(path);
      return Promise.resolve();
    },
  });
}

const between = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `found: ${start}`);
  return source.slice(from, to);
};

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
  // `log`: what reached the disk ("stored") and what was shut down, in order.
  const app = { exited: false, prompts: [], shown: 0, answer: 0, write, log: [] };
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
      const result = gate?.answer ?? run(...args);
      if (result?.success) app.log.push("stored");
      return result;
    };
  const listeners = {};
  const listen = (name) => (callback) => {
    (listeners[name] ??= []).push(callback);
    return () => {};
  };
  const tell = (name, payload) => listeners[name].forEach((listener) => listener(payload));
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
    delete globalThis.__tree;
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
    }[ms];
    if (!held) return realSetTimeout(callback, ms, ...args);
    const key = { hasRef: () => true, ref() {}, unref() {} };
    held.set(key, callback);
    return key;
  };
  t.after(() => mainTimers.clear());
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
  const quitCode = between(
    source,
    "  let isShuttingDown = false;",
    "\n}\n\nfunction performSyncTeardown"
  );
  const wiring = between(
    source,
    "const isLiveWindow =",
    "// Ensure macOS menus use the proper casing"
  );
  const updaterWiring = between(
    source,
    "  updateManager = new UpdateManager({",
    "  windowsKeyManager = new WindowsKeyManager()"
  );
  const relaunchWiring = between(
    source.slice(source.indexOf("  ipcHandlers = new IPCHandlers({")),
    "\n  });\n",
    "\n}\n"
  ).replace("\n  });\n", "");
  // Set above the handlers' creation, it would stop the app from starting.
  assert.match(relaunchWiring, /ipcHandlers\.saveBeforeRelaunch = /);
  const windowListener = between(
    readSource("src/helpers/windowManager.js"),
    '    app.on("before-quit", () => {',
    "\n    });\n"
  );
  const ipcSource = readSource("src/helpers/ipcHandlers.js");
  const relaunchCode = between(
    ipcSource,
    "    const relaunch = async (",
    '    ipcMain.handle("relaunch-app"'
  );
  const wipeMethod = between(
    ipcSource,
    "  _wipeForWorkspaceRemoval(removal) {",
    "  _getPersonalDictionarySafe() {"
  );
  const deleteMethod = between(ipcSource, "  deleteNoteInternal(id) {", "\n}\n\nmodule.exports");
  const beforeQuit = [];
  const context = {
    process: { env: {}, platform: "darwin" },
    require: (id) =>
      id.endsWith("localDataWipe")
        ? { requestWorkspaceRemovalWipe: () => true }
        : recorder(app.log, "mediaPlayer"),
    app: {
      on: (event, callback) => event === "before-quit" && beforeQuit.push(callback),
      getPath: () => "",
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
        // A test that never lets the app close would otherwise be asked for ever.
        if (app.prompts.length > 5) return { response: 1 };
        await app.onPrompt?.();
        return { response: app.answer };
      },
    },
    i18nMain: { t: (key) => key },
    debugLogger: { warn() {}, error() {}, info() {}, debug() {} },
    ipcHandlers: recorder(app.log, "ipcHandlers", {
      databaseManager: {
        get db() {
          return db.db;
        },
        deleteNote: (id) => db.deleteNote(id),
      },
      _captureMirrorDeletionNotes() {},
      notifyVectorChanges() {},
      _asyncMirrorDelete() {},
      _diarizationClusterDurationsByNote: null,
      _workspaceRemovalWipeRequested: false,
    }),
    UpdateManager: function (options) {
      return recorder(app.log, "updateManager", {
        ...options,
        isQuittingForUpdate: false,
        setWindowManager() {},
        hasStagedUpdate: () => false,
        deferInstallOnQuit() {},
      });
    },
    autoStart: { scheduleRelaunch: () => app.relaunches++ },
    generationChanged: () => false,
    tokenStore: { get: () => null },
    broadcastToWindows: (channel, payload) =>
      channel === "note-deleted" && tell("noteDeleted", payload),
    setImmediate: (callback) => callback(),
    sidecarRegistry: {
      async shutdownAll() {
        app.log.push("sidecars");
        await app.sidecars;
      },
    },
    windowManager: {
      showControlPanel: () => app.shown++,
      controlPanelWindow: {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        webContents: {
          isCrashed: () => false,
          isLoadingMainFrame: () => false,
          executeJavaScript: async (script) => vm.runInNewContext(script, { window: page }),
        },
      },
    },
    setTimeout: (callback) => mainTimers.set({}, callback),
    clearTimeout() {},
    wakeRewarmTimer: null,
    isSavingBeforeQuit,
    updateManager: null,
    windows: recorder(app.log, "windowManager", { isQuitting: false }),
  };
  for (const name of SHUT_DOWN) context[name] = recorder(app.log, name);
  app.relaunches = 0;
  vm.runInNewContext(
    `${wiring}
    ${quitCode}
    ${source.slice(source.indexOf("function performSyncTeardown()"))}
    ${updaterWiring}
    ipcHandlers.updateManager = updateManager;
    ${relaunchWiring}
    (function () {${relaunchCode}}).call(ipcHandlers);
    (function () {${windowListener}\n});}).call(windows);
    ipcHandlers._wipeForWorkspaceRemoval = ({${wipeMethod}})._wipeForWorkspaceRemoval;
    ipcHandlers.deleteNoteInternal = ({${deleteMethod}}).deleteNoteInternal;`,
    context
  );

  const quit = () => beforeQuit.forEach((listener) => listener({ preventDefault() {} }));

  return Object.assign(app, {
    notes,
    meeting,
    main: context,
    /** What the updater does to install, whose own checks updaterPolicy.test.js covers. */
    install: (exit) => context.updateManager.saveBeforeInstall(exit),
    relaunch: () => context.ipcHandlers.relaunchApp(),
    wipe: () => context.ipcHandlers._wipeForWorkspaceRemoval({ workspaceId: "w" }),
    windowsQuitting: () => context.windows.isQuitting,
    shutDown: () => app.log.filter((entry) => entry !== "stored"),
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
    say: (text) => tell("segment", { text, source: "mic", type: "final", timestamp: Date.now() }),
    // Deleted on another device: main has the tombstone, and this page may have heard.
    vanish(note, { heard = true } = {}) {
      db.db.prepare("UPDATE notes SET deleted_at = datetime('now') WHERE id = ?").run(note.id);
      if (heard) tell("noteDeleted", { id: note.id });
    },
    deleteOpenNote: (note) => React.act(async () => globalThis.__tree.onDeleteNote(note.id)),
    /** Deleted by the user in this app, wherever in it. */
    remove: (note) => assert.ok(context.ipcHandlers.deleteNoteInternal(note.id).success),
    /** Speaker labels for the finished recording, from main. */
    diarize: (payload) => tell("diarized", payload),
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
      const rows = db.db
        .prepare("SELECT content, enhanced_content, transcript FROM notes WHERE deleted_at IS NULL")
        .all();
      // Windows won't delete the test's folder while a file in it is open.
      db.db.close();
      return rows.map((row) => Object.values(row).filter(Boolean).join("\n")).join("\n");
    },
  });
}

module.exports = { openApp, deferred, settle };
