const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer } = require("../lib/rendererTestHarness");

const DOM_GLOBALS = [
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "MutationObserver",
  "getComputedStyle",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "KeyboardEvent",
  "HTMLInputElement",
  "ResizeObserver",
  "DOMRect",
  "NodeFilter",
];

let happyWindow;

test.before(async () => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window();
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) {
    define(name, happyWindow[name].bind(happyWindow));
  }
  for (const [name, value] of [
    ["offsetWidth", 400],
    ["offsetHeight", 600],
  ]) {
    Object.defineProperty(happyWindow.HTMLElement.prototype, name, {
      configurable: true,
      get: () => value,
    });
  }
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

async function mountVoiceProfiles(t, electronAPI) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  happyWindow.electronAPI = electronAPI;

  const vite = await createRendererServer(t);
  const { VoiceProfilesSection } = await vite.ssrLoadModule(
    "/components/settings/VoiceProfilesSection.tsx"
  );
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
    delete happyWindow.electronAPI;
  });

  const act = (cb) =>
    React.act(async () => {
      await cb();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

  await act(() => root.render(React.createElement(VoiceProfilesSection)));
  return { host, act };
}

function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(
    happyWindow.HTMLInputElement.prototype,
    "value"
  ).set;
  setter.call(input, value);
  input.dispatchEvent(new happyWindow.Event("input", { bubbles: true }));
}

test("VoiceProfilesSection starts collapsed, expands, and confirms before deleting", async (t) => {
  const deleted = [];
  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: async () => [
      {
        id: 7,
        display_name: "Sarah Chen",
        email: "sarah@acme.com",
        sample_count: 5,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-15T00:00:00Z",
      },
    ],
    deleteSpeakerProfile: async (id) => {
      deleted.push(id);
      return { success: true, deleted: true };
    },
  });

  const headerToggle = host.querySelector("button[aria-expanded]");
  assert.equal(headerToggle.getAttribute("aria-expanded"), "false");
  assert.ok(!host.textContent.includes("Sarah Chen"), "collapsed by default");

  await act(() => headerToggle.click());
  assert.equal(headerToggle.getAttribute("aria-expanded"), "true");
  assert.ok(host.textContent.includes("Sarah Chen"));

  const deleteBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.deleteAria"]'
  );
  assert.ok(deleteBtn);
  await act(() => deleteBtn.click());
  assert.equal(deleted.length, 0, "does not delete before confirmation");

  const confirmDeleteBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent.includes("settings.meeting.voiceProfiles.confirmDelete")
  );
  assert.ok(confirmDeleteBtn);
  await act(() => confirmDeleteBtn.click());
  assert.deepEqual(deleted, [7]);
});

test("VoiceProfilesSection requires inline confirmation before merging profiles", async (t) => {
  const merged = [];
  let profiles = [
    {
      id: 1,
      display_name: "Sarah Chen",
      email: "sarah@acme.com",
      sample_count: 5,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-15T00:00:00Z",
    },
    {
      id: 2,
      display_name: "Sarah Duplicate",
      email: null,
      sample_count: 2,
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-01-16T00:00:00Z",
    },
  ];
  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: async () => profiles,
    mergeSpeakerProfiles: async (targetId, sourceId) => {
      merged.push([targetId, sourceId]);
      profiles = [profiles[0]];
      return { success: true, profile: profiles[0] };
    },
  });

  await act(() => host.querySelector("button[aria-expanded]").click());

  const mergeButtons = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.mergeAria"]'
  );
  assert.equal(mergeButtons.length, 2);

  // Open merge popover on the second profile ("Sarah Duplicate", id 2).
  await act(() => mergeButtons[1].click());

  const targetOption = [...happyWindow.document.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Sarah Chen")
  );
  assert.ok(targetOption, "merge target option renders");
  await act(() => targetOption.click());

  // Selecting a target must ask for confirmation instead of merging immediately.
  assert.equal(merged.length, 0);
  assert.ok(host.textContent.includes("settings.meeting.voiceProfiles.confirmMergePrompt"));

  // Cancelling aborts without calling IPC.
  const cancelBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "notes.speaker.cancel"
  );
  assert.ok(cancelBtn);
  await act(() => cancelBtn.click());
  assert.equal(merged.length, 0);

  // Repeating and clicking confirm Merge performs mergeSpeakerProfiles(targetId=1, sourceId=2).
  const mergeButtonsAgain = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.mergeAria"]'
  );
  await act(() => mergeButtonsAgain[1].click());
  const targetOptionAgain = [...happyWindow.document.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Sarah Chen")
  );
  await act(() => targetOptionAgain.click());

  const confirmMergeBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "settings.meeting.voiceProfiles.confirmMerge"
  );
  assert.ok(confirmMergeBtn);
  await act(() => confirmMergeBtn.click());
  assert.deepEqual(merged, [[1, 2]]);
});

test("VoiceProfilesSection warns on email collision during edit and requires explicit Merge & save click", async (t) => {
  const renamed = [];
  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: async () => [
      {
        id: 1,
        display_name: "Sarah Chen",
        email: "sarah@acme.com",
        sample_count: 5,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-15T00:00:00Z",
      },
      {
        id: 2,
        display_name: "Sarah J",
        email: null,
        sample_count: 1,
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-16T00:00:00Z",
      },
    ],
    renameSpeakerProfile: async (id, name, email) => {
      renamed.push([id, name, email]);
      return {
        success: true,
        profile: {
          id: 1,
          display_name: name,
          email,
          sample_count: 6,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-17T00:00:00Z",
        },
      };
    },
  });

  await act(() => host.querySelector("button[aria-expanded]").click());

  const editButtons = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.editAria"]'
  );
  await act(() => editButtons[1].click());

  const emailInput = host.querySelector('input[type="email"]');
  assert.ok(emailInput);
  await act(() => setInputValue(emailInput, "SARAH@acme.com"));

  assert.ok(
    host.textContent.includes("settings.meeting.voiceProfiles.emailMergeWarning"),
    "renders email-collision merge warning"
  );

  // Pressing Enter must NOT silently merge when an email collision is active.
  await act(() =>
    emailInput.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    )
  );
  assert.equal(renamed.length, 0);

  const mergeAndSaveBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent.includes("settings.meeting.voiceProfiles.mergeAndSave")
  );
  assert.ok(mergeAndSaveBtn, "button switches to Merge & save");
  await act(() => mergeAndSaveBtn.click());
  assert.deepEqual(renamed, [[2, "Sarah J", "sarah@acme.com"]]);
});

test("H17 & L14: VoiceProfilesSection reloads cleanly on account scope change, ignores stale responses, disables all row actions while busy, and Escape cancels confirmations", async (t) => {
  let scopeListener = null;
  let resolveFirstFetch;
  let resolveRename;
  let fetchCount = 0;

  const accountAProfiles = [
    {
      id: 1,
      display_name: "Alice A",
      email: "alice@a.com",
      sample_count: 4,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-15T00:00:00Z",
    },
    {
      id: 2,
      display_name: "Bob A",
      email: null,
      sample_count: 2,
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-01-16T00:00:00Z",
    },
  ];
  const accountBProfiles = [
    {
      id: 99,
      display_name: "Zoe B",
      email: "zoe@b.com",
      sample_count: 3,
      created_at: "2026-02-01T00:00:00Z",
      updated_at: "2026-02-15T00:00:00Z",
    },
  ];

  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      if (fetchCount === 2) {
        return Promise.resolve(accountAProfiles);
      }
      return Promise.resolve(accountBProfiles);
    },
    onDatabaseAccountScopeChanged: (cb) => {
      scopeListener = cb;
      return () => {
        scopeListener = null;
      };
    },
    renameSpeakerProfile: () =>
      new Promise((resolve) => {
        resolveRename = resolve;
      }),
  });

  await act(() => host.querySelector("button[aria-expanded]").click());

  // Trigger a second load via scope change BEFORE the first fetch resolves;
  // then resolve the stale first fetch and confirm it does not overwrite newer results.
  assert.ok(scopeListener, "subscribes to onDatabaseAccountScopeChanged");
  await act(() => scopeListener({ accountId: "account-a" }));
  assert.ok(host.textContent.includes("Alice A"));

  await act(() => resolveFirstFetch([{ ...accountAProfiles[0], display_name: "Stale Ghost" }]));
  assert.ok(!host.textContent.includes("Stale Ghost"), "ignores stale out-of-order response");
  assert.ok(host.textContent.includes("Alice A"));

  // Escape cancels inline delete confirmation.
  const deleteButtons = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.deleteAria"]'
  );
  await act(() => deleteButtons[0].click());
  assert.ok(host.textContent.includes("settings.meeting.voiceProfiles.confirmDelete"));
  await act(() =>
    happyWindow.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  assert.ok(
    !host.textContent.includes("settings.meeting.voiceProfiles.confirmDelete"),
    "Escape dismisses inline delete confirmation"
  );

  // Starting an edit save disables mutation actions across ALL rows (not just the busy row).
  const editButtons = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.editAria"]'
  );
  await act(() => editButtons[0].click());
  const saveBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "notes.speaker.save"
  );
  await act(() => saveBtn.click());

  const otherRowEditBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.editAria"]'
  );
  assert.equal(otherRowEditBtn.disabled, true, "other rows are disabled while mutation is busy");

  // Silent reload completes without flashing the loading indicator.
  await act(() =>
    resolveRename({
      success: true,
      profile: accountAProfiles[0],
    })
  );
  assert.ok(!host.textContent.includes("settings.meeting.voiceProfiles.loading"));

  // Account switch resets active confirmation/edit state and loads Account B's profiles.
  const editBtnsNow = host.querySelectorAll(
    'button[aria-label="settings.meeting.voiceProfiles.editAria"]'
  );
  await act(() => editBtnsNow[0].click());
  assert.ok(host.querySelector('input[type="email"]'), "edit mode open before account switch");

  await act(() => scopeListener({ accountId: "account-b" }));
  assert.equal(host.querySelector('input[type="email"]'), null, "account switch resets edit mode");
  assert.ok(host.textContent.includes("Zoe B"), "loads new account profiles");
  assert.ok(!host.textContent.includes("Alice A"), "clears previous account profiles");
});

test("R3-M5: capture-phase Escape stops propagation before document-level modal Escape listeners for delete, merge, and edit", async (t) => {
  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: async () => [
      {
        id: 1,
        display_name: "Sarah Chen",
        email: "sarah@acme.com",
        sample_count: 5,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-15T00:00:00Z",
      },
      {
        id: 2,
        display_name: "Bob Lee",
        email: null,
        sample_count: 2,
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-16T00:00:00Z",
      },
    ],
  });

  let documentCaptureSawEscape = 0;
  const docListener = (e) => {
    if (e.key === "Escape") documentCaptureSawEscape += 1;
  };
  happyWindow.document.addEventListener("keydown", docListener, true);
  t.after(() => happyWindow.document.removeEventListener("keydown", docListener, true));

  await act(() => host.querySelector("button[aria-expanded]").click());

  // 1. Delete confirmation
  const deleteBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.deleteAria"]'
  );
  await act(() => deleteBtn.click());
  assert.ok(host.textContent.includes("settings.meeting.voiceProfiles.confirmDelete"));
  await act(() =>
    happyWindow.document.body.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    )
  );
  assert.ok(!host.textContent.includes("settings.meeting.voiceProfiles.confirmDelete"));
  assert.equal(
    documentCaptureSawEscape,
    0,
    "delete confirm Escape does not reach document listener"
  );

  // 2. Edit mode
  const editBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.editAria"]'
  );
  await act(() => editBtn.click());
  const nameInput = host.querySelector('input[type="email"]');
  assert.ok(nameInput);
  await act(() =>
    nameInput.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    )
  );
  assert.equal(host.querySelector('input[type="email"]'), null, "Escape exits edit mode");
  assert.equal(documentCaptureSawEscape, 0, "edit mode Escape does not reach document listener");

  // 3. Merge confirmation
  const mergeBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.mergeAria"]'
  );
  await act(() => mergeBtn.click());
  const targetOption = [...happyWindow.document.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Bob Lee")
  );
  await act(() => targetOption.click());
  assert.ok(host.textContent.includes("settings.meeting.voiceProfiles.confirmMergePrompt"));
  await act(() =>
    happyWindow.document.body.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    )
  );
  assert.ok(!host.textContent.includes("settings.meeting.voiceProfiles.confirmMergePrompt"));
  assert.equal(
    documentCaptureSawEscape,
    0,
    "merge confirm Escape does not reach document listener"
  );

  // 4. When no inline state is active, Escape DOES propagate to the document listener.
  await act(() =>
    happyWindow.document.body.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    )
  );
  assert.equal(
    documentCaptureSawEscape,
    1,
    "Escape reaches document listener once inline modes are closed"
  );
});

test("R3-M8: in-flight mutation from Account A is ignored after account scope change and cannot corrupt Account B UI", async (t) => {
  let scopeListener = null;
  let resolveDeleteA;
  let rejectRenameA;
  let currentAccount = "A";

  const accountAProfiles = [
    {
      id: 1,
      display_name: "Alice A",
      email: "alice@a.com",
      sample_count: 4,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-15T00:00:00Z",
    },
  ];
  const accountBProfiles = [
    {
      // Same numeric SQLite id=1 as Account A!
      id: 1,
      display_name: "Zoe B",
      email: "zoe@b.com",
      sample_count: 3,
      created_at: "2026-02-01T00:00:00Z",
      updated_at: "2026-02-15T00:00:00Z",
    },
  ];

  const { host, act } = await mountVoiceProfiles(t, {
    getSpeakerProfiles: async () => (currentAccount === "A" ? accountAProfiles : accountBProfiles),
    onDatabaseAccountScopeChanged: (cb) => {
      scopeListener = cb;
      return () => {
        scopeListener = null;
      };
    },
    deleteSpeakerProfile: () =>
      new Promise((resolve) => {
        resolveDeleteA = resolve;
      }),
    renameSpeakerProfile: () =>
      new Promise((_resolve, reject) => {
        rejectRenameA = reject;
      }),
  });

  await act(() => host.querySelector("button[aria-expanded]").click());
  assert.ok(host.textContent.includes("Alice A"));

  // Start deleting profile id=1 in Account A (in flight).
  await act(() =>
    host.querySelector('button[aria-label="settings.meeting.voiceProfiles.deleteAria"]').click()
  );
  const confirmDeleteBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent.includes("settings.meeting.voiceProfiles.confirmDelete")
  );
  await act(() => confirmDeleteBtn.click());

  // Switch to Account B while Account A's delete is still pending.
  currentAccount = "B";
  await act(() => scopeListener({ accountId: "account-b" }));
  assert.ok(host.textContent.includes("Zoe B"));

  // Now Account A's delete resolves with success — it must NOT remove Account B's id=1 profile!
  await act(() => resolveDeleteA({ success: true, deleted: true }));
  assert.ok(host.textContent.includes("Zoe B"), "Account B profile with same id=1 is untouched");
  assert.equal(host.querySelector('[role="alert"]'), null, "no stale error banner shown");

  // Also test stale rejected rename after switching back to Account A.
  await act(() =>
    host.querySelector('button[aria-label="settings.meeting.voiceProfiles.editAria"]').click()
  );
  const saveBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "notes.speaker.save"
  );
  await act(() => saveBtn.click());

  currentAccount = "A";
  await act(() => scopeListener({ accountId: "account-a" }));
  assert.ok(host.textContent.includes("Alice A"));

  await act(() => rejectRenameA(new Error("Account B stale failure")));
  assert.equal(
    host.querySelector('[role="alert"]'),
    null,
    "stale rejected mutation from previous account does not show error banner"
  );
});
