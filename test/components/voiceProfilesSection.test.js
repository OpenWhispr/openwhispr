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
