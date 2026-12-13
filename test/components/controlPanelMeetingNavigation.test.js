const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

// The real ControlPanel, so its wiring (main's pending navigation to the recording
// request, the New chat menu) is what's under test; everything it renders around that is a stub.
const NULL_COMPONENT = "export default () => null;";
const MOCKS = {
  "./notes/PersonalNotesView": `
    export default function PersonalNotesView(props) {
      globalThis.__notesProps = props;
      return null;
    }`,
  "/hooks/useCreateNote": `
    export const useCreateNote = (canAutoStart) => {
      globalThis.__createNoteCheck = canAutoStart;
      return { createNote() {}, createNoteIn() {} };
    };
    export const startRecordingForNote = async (note, _recorderName, startSource, canAutoStart) => {
      if (canAutoStart && !canAutoStart()) return false;
      globalThis.__starts.push([note.id, startSource]);
      return true;
    };`,
  "/ui/useToast": `
    const toast = () => "1";
    export const useToast = () => ({ toast, dismiss() {} });
  `,
  "/useAuth": `
    export const useAuth = () => ({ isLoaded: true, isSignedIn: true, user: null });`,
  "/hooks/useSignOut": "export const useSignOut = () => ({ signOut() {} });",
  "/hooks/useHotkey": `export const useHotkey = () => ({ hotkey: "F8" });`,
  "/hooks/useUpdater": `
    export const useUpdater = () => ({
      status: {},
      info: null,
      downloadProgress: 0,
      isChecking: false,
      isDownloading: false,
      isInstalling: false,
      check() {},
      download() {},
      install() {},
    });`,
  "/hooks/useUsage": "export const useUsage = () => null;",
  "/hooks/useJoinableWorkspaces":
    "export const useJoinableWorkspaces = () => ({ joinable: [], allJoinable: [], actionableCount: 0, pending: false, dismiss() {}, closePrompt() {}, markRequested() {}, removeEntry() {}, reload() {} });",
  "/hooks/useSignInCloudNudge": "export const useSignInCloudNudge = () => {};",
  "/services/SyncService.js":
    "export const syncService = { setNoteOpen() {}, start() {}, stop() {} };",
  "./UpgradePrompt": NULL_COMPONENT,
  "./PostMigrationOnboarding": NULL_COMPONENT,
  "./RequiredModelsBanner": "export const RequiredModelsBanner = () => null;",
  "./GpuAccelerationBanner": "export const GpuAccelerationBanner = () => null;",
  "./ControlPanelSidebar": NULL_COMPONENT,
  "./ControlPanelTopBar": "export default (props) => props.actions ?? null;",
  "./HistoryView": NULL_COMPONENT,
  "./MeetingRecordingMount": NULL_COMPONENT,
  "./notes/MeetingRecordingPill": NULL_COMPONENT,
  "./notes/NewNoteMenu": `
    export default function NewNoteMenu(props) {
      globalThis.__newNoteMenu = props;
      return null;
    }`,
  "./chat/ChatView": NULL_COMPONENT,
  "./ProfileMenu": NULL_COMPONENT,
  "./notes/BackgroundActionToastListener": NULL_COMPONENT,
  "./notes/AssistantNoteUndoListener": NULL_COMPONENT,
  "./notes/SpaceSyncToastListener": NULL_COMPONENT,
  "./SharedDictionaryArrivalToastListener": NULL_COMPONENT,
  "./AcceptInvitationModal": NULL_COMPONENT,
  "./JoinYourTeamModal": NULL_COMPONENT,
};

const NOTE = { id: 9, space_id: 1, folder_id: null, title: "Standup", note_type: "meeting" };

function electronApi(navigation, calls) {
  const known = {
    getPlatform: () => "darwin",
    getPendingMeetingNoteNavigation: async () => navigation,
    confirmMeetingNoteNavigation: async () => ({ success: true, value: NOTE }),
    meetingNoteOpenedWithoutRecording: async (id) => calls.noteOnly.push(id),
    meetingNoteClosed: async (id) => calls.closed.push(id),
    restoreFromMeetingMode: async () => calls.restore.push(true),
    getSpaces: async () => [{ id: 1, kind: "private" }],
    getFolders: async () => [],
    getFolderNoteCounts: async () => [],
    getNotes: async () => [],
    getContainerNotes: async () => [],
    getNote: async () => NOTE,
    getTranscriptions: async () => [],
  };
  return new Proxy(known, {
    get: (target, name) =>
      target[name] ?? (String(name).startsWith("on") ? () => () => {} : async () => undefined),
  });
}

async function mount(
  t,
  navigation,
  transcriptionStart,
  features = {},
  apiOverrides = {},
  mockModules = {}
) {
  let root;
  const unmount = async () => {
    const mounted = root;
    root = null;
    await React.act(async () => mounted.unmount());
  };
  t.after(async () => {
    if (root) await unmount();
    delete globalThis.__notesProps;
    delete globalThis.__starts;
    delete globalThis.__createNoteCheck;
    delete globalThis.__newNoteMenu;
  });
  const calls = { noteOnly: [], restore: [], closed: [], unmount, vite: null };
  globalThis.__starts = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: Object.assign(electronApi(navigation, calls), apiOverrides),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "control-panel-meeting-navigation-",
    mockModules: { ...MOCKS, ...mockModules },
  });
  calls.vite = vite;
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.11.1",
    policy: {
      version: 1,
      transcription: { allowedModes: ["openwhispr", "local"], allowedByokProviders: [] },
      llm: { allowedModes: ["openwhispr"], allowedByokProviders: [] },
      features,
      meetings: { transcriptionStart },
      sharing: { externalLinkSharing: "allowed" },
      dataRetention: {
        audioRetentionMaxDays: null,
        localHistoryMode: "user_choice",
        cloudBackupAllowed: true,
      },
      minAppVersion: null,
    },
  });
  const { SettingsHost } = await vite.ssrLoadModule("/components/SettingsHost.tsx");
  const { default: ControlPanel } = await vite.ssrLoadModule("/components/ControlPanel.tsx");
  let settingsNavigation = null;
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(SettingsHost, null, (navigation) => {
        settingsNavigation = navigation;
        return React.createElement(ControlPanel, { settingsNavigation: navigation });
      })
    )
  );
  calls.settingsNavigation = settingsNavigation;
  return calls;
}

// The drain loads the lazy editor and confirms the note over IPC before it settles.
async function until(condition) {
  for (let attempt = 0; attempt < 500 && !condition(); attempt += 1) {
    await React.act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.ok(condition(), "timed out waiting for the meeting navigation to settle");
}

const NOTIFICATION = {
  navigationId: "nav",
  noteSessionId: "session",
  noteId: 9,
  spaceId: 1,
  folderId: null,
};

test("a meeting prompt records under automatic policy", async (t) => {
  const calls = await mount(t, NOTIFICATION, "automatic");
  await until(() => globalThis.__starts.length > 0);
  assert.deepEqual(globalThis.__starts, [[9, "prompt"]]);
  assert.equal(globalThis.__createNoteCheck(), true, "New note follows the policy too");
  assert.deepEqual(calls.noteOnly, []);
});

test("a meeting prompt only opens the note under manual policy", async (t) => {
  const calls = await mount(t, NOTIFICATION, "manual");
  await until(() => calls.noteOnly.length > 0);
  assert.deepEqual(globalThis.__starts, []);
  assert.deepEqual(calls.noteOnly, ["session"]);
  assert.deepEqual(calls.restore, [], "suppression leaves the layout alone");
  assert.equal(globalThis.__createNoteCheck(), false, "New note follows the policy too");
});

test("a pending navigation hands its trigger, start source and session to the notes view", async (t) => {
  await mount(
    t,
    {
      noteId: 9,
      folderId: null,
      event: null,
      trigger: "hotkey",
      startSource: "tray",
      noteSessionId: "session",
    },
    "manual"
  );
  await until(() => globalThis.__notesProps?.meetingRecordingRequest);
  const request = globalThis.__notesProps.meetingRecordingRequest;
  assert.equal(request.trigger, "hotkey");
  assert.equal(request.startSource, "tray");
  assert.equal(request.noteSessionId, "session");
  assert.equal(globalThis.__notesProps.canAutoStartMeeting, globalThis.__createNoteCheck);
});

test("a navigation the panel unmounted before reading closes its session", async (t) => {
  const pending = Promise.withResolvers();
  const calls = await mount(t, pending.promise, "manual");
  await calls.unmount();
  pending.resolve({
    noteId: 9,
    folderId: null,
    event: null,
    trigger: "calendar-join",
    noteSessionId: "session",
  });
  await new Promise(setImmediate);
  assert.deepEqual(calls.closed, ["session"], "main already gave this navigation away");
});

test("an older meeting's recording request waits for its saved note to load", async (t) => {
  const saved = Promise.withResolvers();
  const note = { ...NOTE, folder_id: 10, transcript: "Previously saved meeting words." };
  t.after(() => saved.resolve(note));
  let pageLoaded = false;
  const { vite } = await mount(
    t,
    { noteId: 9, spaceId: 1, folderId: 10, trigger: "calendar-join", noteSessionId: "session" },
    "automatic",
    {},
    {
      getFolders: async () => [{ id: 10, space_id: 1, name: "Meetings", is_default: 1 }],
      getNotes: async () => {
        pageLoaded = true;
        return Array.from({ length: 50 }, (_, index) => ({ ...note, id: 100 + index }));
      },
      getNote: async () => saved.promise,
    }
  );
  await until(() => pageLoaded && globalThis.__notesProps);
  assert.equal(globalThis.__notesProps.meetingRecordingRequest, null);

  await React.act(async () => saved.resolve(note));
  await until(() => globalThis.__notesProps.meetingRecordingRequest);

  const store = await vite.ssrLoadModule("/stores/noteStore.ts");
  assert.equal(globalThis.__notesProps.meetingRecordingRequest.noteId, 9);
  assert.equal(store.getNoteFromStore(9)?.transcript, "Previously saved meeting words.");
});

for (const interruption of ["unmount", "account change", "note switch"]) {
  test(`a delayed meeting load cannot request recording after ${interruption}`, async (t) => {
    const saved = Promise.withResolvers();
    t.after(() => saved.resolve(NOTE));
    let requested = false;
    const calls = await mount(
      t,
      { noteId: 9, spaceId: 1, folderId: null, trigger: "calendar-join", noteSessionId: "session" },
      "automatic",
      {},
      {
        getNote: async () => {
          requested = true;
          return saved.promise;
        },
      }
    );
    await until(() => requested && globalThis.__notesProps);
    const store = await calls.vite.ssrLoadModule("/stores/noteStore.ts");
    if (interruption === "unmount") await calls.unmount();
    else {
      await React.act(async () => {
        if (interruption === "account change") store.resetForAccountChange();
        else store.setActiveNoteId(123);
      });
    }

    await React.act(async () => {
      saved.resolve(NOTE);
      await new Promise(setImmediate);
    });

    assert.equal(globalThis.__notesProps.meetingRecordingRequest, null);
    assert.ok(calls.closed.includes("session"));
    if (interruption === "account change") assert.equal(store.getNoteFromStore(9), null);
  });
}

for (const unavailable of [null, { ...NOTE, deleted_at: "2026-11-17T10:00:00Z" }]) {
  test(`an ${unavailable ? "already deleted" : "unavailable"} meeting never requests recording`, async (t) => {
    const calls = await mount(
      t,
      { noteId: 9, spaceId: 1, folderId: null, trigger: "calendar-join", noteSessionId: "session" },
      "automatic",
      {},
      { getNote: async () => unavailable }
    );
    await until(() => calls.closed.includes("session") && globalThis.__notesProps);
    assert.equal(globalThis.__notesProps.meetingRecordingRequest, null);
    assert.deepEqual(globalThis.__starts, []);
  });
}

// Main names the recording's original note (8); the live recording moved to a
// recovery copy (9). Only a navigation for that recording follows it. The folder
// the recording started in (5) may be stale, since moving the note doesn't
// update it, so no navigation switches folders.
for (const recordingSessionId of ["live", "ended", undefined]) {
  const follows = recordingSessionId === "live";
  test(`a note navigation ${follows ? "follows the live recording to its recovery copy" : `for ${recordingSessionId ?? "no"} recording opens the note main named`}`, async (t) => {
    const folderLoads = [];
    const { vite } = await mount(
      t,
      null,
      "automatic",
      {},
      {
        getPendingNoteNavigation: async () => ({ noteId: 8, recordingSessionId }),
        getNotes: async (_type, _limit, folderId) => {
          if (folderId != null) folderLoads.push(folderId);
          return [];
        },
      },
      {
        "/stores/meetingRecordingStore": `
        const state = { isRecording: true, recordingNoteId: 9, recordingFolderId: 5 };
        export const getActiveRecordingSessionId = () => "live";
        export const useMeetingRecordingStore = Object.assign((select) => select(state), {
          getState: () => state,
        });
        export const useIsMeetingMode = () => false;
        export const useIsNarrowWindow = () => false;
      `,
      }
    );
    const store = await vite.ssrLoadModule("/stores/noteStore.ts");
    await until(() => store.getActiveNoteIdValue() === (follows ? 9 : 8));
    assert.deepEqual(folderLoads, []);
  });
}

test("hotkey navigation does not snap to side-panel while another note owns a recording", async (t) => {
  let snaps = 0;
  await mount(
    t,
    {
      noteId: 9,
      spaceId: 1,
      folderId: null,
      trigger: "hotkey",
      startSource: "hotkey",
      noteSessionId: "s-hotkey",
    },
    "automatic",
    { meetingHotkeyLayoutMode: "side-panel" },
    {
      snapToMeetingMode: async () => {
        snaps += 1;
      },
    },
    {
      "/stores/meetingRecordingStore": `
        const state = { isRecording: true, recordingNoteId: 8, recordingFolderId: null };
        export const getActiveRecordingSessionId = () => "live";
        export const useMeetingRecordingStore = Object.assign((select) => select(state), {
          getState: () => state,
        });
        export const useIsMeetingMode = () => false;
        export const useIsNarrowWindow = () => false;
      `,
    }
  );
  await until(() => globalThis.__notesProps?.meetingRecordingRequest?.noteSessionId === "s-hotkey");
  assert.equal(snaps, 0);
});

test("note navigation closes an open Settings modal before showing the recording note", async (t) => {
  let onNotePending;
  globalThis.__settingsMounted = false;
  t.after(() => delete globalThis.__settingsMounted);
  const { vite, settingsNavigation } = await mount(
    t,
    null,
    "automatic",
    {},
    {
      getPendingNoteNavigation: async () => null,
      onNoteNavigationPending: (cb) => {
        onNotePending = cb;
        return () => {};
      },
    },
    {
      "./SettingsModal": `
        import { useEffect } from "react";
        export default function SettingsModal() {
          useEffect(() => {
            globalThis.__settingsMounted = true;
            return () => {
              globalThis.__settingsMounted = false;
            };
          }, []);
          return null;
        }`,
      "/stores/meetingRecordingStore": `
        const state = { isRecording: true, recordingNoteId: 9, recordingFolderId: null };
        export const getActiveRecordingSessionId = () => "live";
        export const useMeetingRecordingStore = Object.assign((select) => select(state), {
          getState: () => state,
        });
        export const useIsMeetingMode = () => false;
        export const useIsNarrowWindow = () => false;
      `,
    }
  );
  await React.act(async () => settingsNavigation.getState().openSettings("general"));
  await until(() => typeof onNotePending === "function" && globalThis.__settingsMounted === true);
  globalThis.window.electronAPI.getPendingNoteNavigation = async () => ({
    noteId: 8,
    recordingSessionId: "live",
  });
  await React.act(async () => onNotePending());
  const store = await vite.ssrLoadModule("/stores/noteStore.ts");
  await until(() => store.getActiveNoteIdValue() === 9 && globalThis.__settingsMounted === false);
  assert.equal(globalThis.__settingsMounted, false);
});

test("New chat from the menu opens a new chat, not the conversation Chat had open", async (t) => {
  const { vite } = await mount(t, null, "automatic", { agentEnabled: true });
  const { useChatTurnStore, selectChat } = await vite.ssrLoadModule("/stores/chatTurnStore.ts");
  selectChat({ kind: "conversation", conversationId: 7 });
  await React.act(async () => globalThis.__newNoteMenu.onNewChat());
  assert.deepEqual(useChatTurnStore.getState().selection, { kind: "new-chat" });
});

test("History retry cleans Sarvam's English output and translates it back to a Hindi target", async (t) => {
  let provider = "sarvam";
  let routeKind = null;
  let duringRetry = () => {};
  const calls = [];
  const updates = [];
  let rawText = "Good morning.";
  globalThis.__retryReason = async (text, model, _agent, config) => {
    calls.push([model, config.language]);
    if (model !== "translation-model") return text;
    return config.language === "ja" ? "会議の資料です。" : "सुप्रभात।";
  };
  t.after(() => {
    delete globalThis.__historyRetry;
    delete globalThis.__retryReason;
  });
  const { vite } = await mount(
    t,
    null,
    "automatic",
    {},
    {
      getDatabaseAccountScope: async () => ({ visibleAccountId: null }),
      retryTranscription: async (_id, settings) => {
        duringRetry(settings);
        return {
          success: true,
          transcription: { id: 1, text: rawText, provider, route_kind: routeKind },
        };
      },
      updateTranscriptionText: async (id, text) => {
        updates.push(text);
        return { success: true, transcription: { id, text, provider, route_kind: routeKind } };
      },
    },
    {
      "./HistoryView":
        "export default (props) => { globalThis.__historyRetry = props.onRetryTranscription; return null; };",
      "/services/ReasoningService":
        "export default { processText: (...args) => globalThis.__retryReason(...args) };",
    }
  );
  globalThis.window.location = { search: "" };
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  await React.act(async () => {
    usePolicyStore.setState({ status: "unmanaged", policy: null });
    useSettingsStore.setState({
      transcriptionMode: "providers",
      cloudTranscriptionMode: "byok",
      useLocalWhisper: false,
      cloudTranscriptionProvider: "sarvam",
      sarvamMode: "translate",
      preferredLanguage: "ja",
      useCleanupModel: true,
      cleanupMode: "providers",
      cleanupProvider: "openai",
      cleanupModel: "cleanup-model",
      useDictationTranslation: true,
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "translation-model",
      translationTargetLanguage: "hi",
      translationSourceLanguage: "hi",
    });
  });
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [["cleanup-model", "en"]]);
  routeKind = "translation";
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [
    ["cleanup-model", "en"],
    ["translation-model", "hi"],
  ]);
  provider = "local";
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [["cleanup-model", "hi"]]);
  await React.act(async () => {
    useSettingsStore.setState({
      useDictationTranslation: false,
      translationSourceLanguage: "auto",
    });
  });
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [["cleanup-model", "auto"]]);
  routeKind = null;
  duringRetry = (settings) => {
    assert.equal(settings.preferredLanguage, "ja");
    useSettingsStore.setState({ preferredLanguage: "fr" });
  };
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [["cleanup-model", "ja"]]);
  duringRetry = () => {};
  provider = "sarvam";
  rawText = "मेरा नाम राज है।";
  routeKind = "translation";
  await React.act(async () => {
    useSettingsStore.setState({
      sarvamMode: "transcribe",
      useDictationTranslation: true,
      translationSourceLanguage: "ja",
      translationTargetLanguage: "ja",
    });
  });
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(calls.splice(0), [
    ["cleanup-model", "auto"],
    ["translation-model", "ja"],
  ]);
  await React.act(async () => useSettingsStore.setState({ translationTargetLanguage: "zh-CN" }));
  duringRetry = () => useSettingsStore.setState({ translationTargetLanguage: "ja" });
  updates.length = 0;
  await React.act(async () => globalThis.__historyRetry(1));
  assert.deepEqual(updates, ["会議の資料です。"]);
});

test("the switcher's Join a workspace dialog closes for good when an invitation link takes over", async (t) => {
  const join = {
    sidebar: null,
    modal: null,
    invitation: null,
    pushToken: null,
    reloads: 0,
    dismissals: 0,
    promptEntries: [],
  };
  globalThis.__joinTest = join;
  t.after(() => delete globalThis.__joinTest);
  await mount(
    t,
    null,
    "automatic",
    {},
    {
      onWorkspaceInvitationToken: (callback) => {
        globalThis.__joinTest.pushToken = callback;
        return () => {};
      },
    },
    {
      "/useAuth": `
        export const useAuth = () => ({
          isLoaded: true,
          isSignedIn: true,
          isOfflineAccount: false,
          user: { id: "u1", email: "ada@acme.com", emailVerified: true },
        });`,
      // The real hook empties its list while it is disabled (an invitation link is open).
      "/hooks/useJoinableWorkspaces": `
        const ENTRY = {
          source: "domain", mode: "request", request_state: "none", invitation_id: null,
          workspace_id: "w-eng", workspace_name: "Engineering", workspace_slug: "eng",
          role: "member", member_count: 3, members: [], inviter_name: null, inviter_email: null,
        };
        export const useJoinableWorkspaces = (_userId, enabled) => ({
          joinable: enabled ? globalThis.__joinTest.promptEntries : [],
          allJoinable: enabled ? [ENTRY] : [],
          actionableCount: enabled ? 1 : 0,
          pending: false,
          dismiss() {
            globalThis.__joinTest.dismissals += 1;
            globalThis.__joinTest.promptEntries = [];
          },
          closePrompt() {},
          markRequested() {},
          removeEntry() {},
          reload() { globalThis.__joinTest.reloads += 1; },
        });`,
      "./ControlPanelSidebar": `
        export default function Sidebar(props) {
          globalThis.__joinTest.sidebar = props;
          return null;
        }`,
      "./JoinYourTeamModal": `
        export default function Modal(props) {
          globalThis.__joinTest.modal = props;
          return null;
        }`,
      "./AcceptInvitationModal": `
        export default function Invitation(props) {
          globalThis.__joinTest.invitation = props;
          return null;
        }`,
    }
  );
  await until(() => join.sidebar?.joinableCount === 1 && join.pushToken !== null);

  await React.act(async () => join.sidebar.onOpenJoinWorkspaces());
  assert.equal(join.modal.manual, true);
  assert.equal(join.modal.joinable.length, 1);
  assert.equal(join.reloads, 1, "opening from the switcher reads the list again");

  await React.act(async () => join.pushToken("invite-token"));
  assert.equal(join.invitation.token, "invite-token");
  assert.equal(join.modal.manual, false);

  // The invitation closes and the list comes back: the dialog must not reopen by itself.
  await React.act(async () => join.invitation.onClose());
  assert.equal(join.sidebar.joinableCount, 1);
  assert.equal(join.modal.manual, false);
  assert.deepEqual(join.modal.joinable, []);

  // Close from the dialog itself ends the manual session too, and dismisses any promptable
  // entry that loaded while browsing so the dialog doesn't snap back into auto-prompt mode.
  join.promptEntries = [
    {
      source: "invitation",
      mode: "join",
      request_state: "none",
      invitation_id: "inv-1",
      workspace_id: "w-inv",
      workspace_name: "Invited",
      workspace_slug: "invited",
      role: "member",
      member_count: 2,
      members: [],
      inviter_name: "Grace",
      inviter_email: "grace@acme.com",
    },
  ];
  await React.act(async () => join.sidebar.onOpenJoinWorkspaces());
  assert.equal(join.modal.manual, true);
  await React.act(async () => join.modal.onDismiss());
  assert.equal(join.modal.manual, false);
  assert.equal(join.dismissals, 1);
  assert.deepEqual(join.modal.joinable, []);
});
