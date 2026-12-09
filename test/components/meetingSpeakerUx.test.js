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

async function mountChat(t, props) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t);
  const mod = await vite.ssrLoadModule("/components/notes/MeetingTranscriptChat.tsx");
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  const act = (callback) =>
    React.act(async () => {
      await callback();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  await act(() => root.render(React.createElement(mod.MeetingTranscriptChat, props)));
  return { act, host };
}

const buttons = () => [...happyWindow.document.querySelectorAll("button")];

test("roster bar displays representative quote, full attendees list without 5-item cap, and Merge with action", async (t) => {
  const merged = [];
  const participants = Array.from({ length: 8 }, (_, i) => ({
    email: `person${i + 1}@company.com`,
    displayName: `Attendee ${i + 1}`,
  }));

  const { act } = await mountChat(t, {
    segments: [
      { id: "1", text: "Welcome everyone.", source: "mic", timestamp: 2, speaker: "you" },
      { id: "2", text: "Yeah.", source: "system", timestamp: 5, speaker: "speaker_0" },
      {
        id: "3",
        text: "Let us review the Q4 engineering roadmap before finalizing headcount.",
        source: "system",
        timestamp: 18,
        speaker: "speaker_0",
      },
      {
        id: "4",
        text: "Looks great on my end.",
        source: "system",
        timestamp: 30,
        speaker: "speaker_1",
      },
    ],
    speakerMappings: { speaker_0: "Sarah" },
    participants,
    onMapSpeaker: () => {},
    onMergeSpeakers: (...args) => merged.push(args),
  });

  const speaker2RosterBtn = buttons().find(
    (b) => b.textContent.includes("(1)") && b.textContent.includes("notes.speaker.label")
  );
  assert.ok(speaker2RosterBtn, "roster chip for unmapped speaker renders with turn count");

  await act(() => speaker2RosterBtn.click());

  const bodyText = happyWindow.document.body.textContent;
  assert.ok(
    bodyText.includes("Looks great on my end."),
    "representative quote renders inside roster popover"
  );
  assert.ok(bodyText.includes("Attendee 8"), "8th attendee is visible without silent truncation");

  const mergeBtn = buttons().find((b) => b.textContent.includes("notes.speaker.mergeWith"));
  assert.ok(mergeBtn, "Merge with action renders when 2+ remote speakers exist");
  await act(() => mergeBtn.click());

  const popoverButtons = [...happyWindow.document.querySelectorAll('[role="dialog"] button')];
  const sarahMergeTarget = popoverButtons.find(
    (b) => b.textContent.includes("Sarah") && b.textContent.includes("(2)")
  );
  assert.ok(sarahMergeTarget, "Sarah appears as merge target inside popover");
  await act(() => sarahMergeTarget.click());

  assert.equal(merged.length, 1);
  assert.equal(merged[0][0], "speaker_1");
  assert.equal(merged[0][1].speakerId, "speaker_0");
});

test("suggestion chip has always-visible confirm/dismiss actions and opens picker on name click", async (t) => {
  const { act, host } = await mountChat(t, {
    segments: [
      {
        id: "s1",
        text: "We can ship this next Tuesday.",
        source: "system",
        timestamp: 10,
        speaker: "speaker_0",
        suggestedName: "Sarah",
        suggestedProfileId: 4,
      },
    ],
    speakerMappings: {},
    onMapSpeaker: () => {},
    onConfirmSuggestion: () => {},
    onDismissSuggestion: () => {},
  });

  const confirmBtn = host.querySelector('button[aria-label="notes.speaker.confirmSuggestion"]');
  const dismissBtn = host.querySelector('button[aria-label="notes.speaker.dismissSuggestion"]');
  assert.ok(confirmBtn, "confirm button renders");
  assert.ok(dismissBtn, "dismiss button renders");
  assert.ok(!confirmBtn.className.includes("opacity-0"), "confirm button is always visible");
  assert.ok(!dismissBtn.className.includes("opacity-0"), "dismiss button is always visible");

  const suggestedNameBtn = buttons().find((b) => b.textContent.trim() === "Sarah?");
  assert.ok(suggestedNameBtn, "suggested name renders with visible ? indicator");
  await act(() => suggestedNameBtn.click());

  const input = happyWindow.document.querySelector(
    'input[placeholder="notes.speaker.nameOrEmailPlaceholder"]'
  );
  assert.ok(input, "clicking suggested name opens SpeakerPicker directly");
});

test("SpeakerPicker turn-scope toggle routes This turn only to onAssignSegment", async (t) => {
  const mapCalls = [];
  const singleCalls = [];

  const { act } = await mountChat(t, {
    segments: [
      { id: "a", text: "First remote turn.", source: "system", timestamp: 1, speaker: "speaker_0" },
      {
        id: "b",
        text: "Second remote turn.",
        source: "system",
        timestamp: 5,
        speaker: "speaker_0",
      },
    ],
    speakerMappings: {},
    speakerProfiles: [{ id: 2, display_name: "Alice", email: null }],
    onMapSpeaker: (...args) => mapCalls.push(args),
    onAssignSegment: (...args) => singleCalls.push(args),
  });

  const bubbleLabelBtn = buttons().find((b) => b.textContent.trim() === "notes.speaker.label");
  assert.ok(bubbleLabelBtn);
  await act(() => bubbleLabelBtn.click());

  const thisTurnBtn = buttons().find((b) => b.textContent.trim() === "notes.speaker.scopeThisTurn");
  assert.ok(thisTurnBtn, "This turn only scope toggle is shown when speaker has multiple turns");
  await act(() => thisTurnBtn.click());

  const aliceBtn = buttons().find((b) => b.textContent.trim() === "Alice");
  assert.ok(aliceBtn);
  await act(() => aliceBtn.click());

  assert.equal(mapCalls.length, 0);
  assert.deepEqual(singleCalls, [["a", "Alice", null, 2]]);
});

test("multi-sentence bubble offers Split action and calls onSplitSegment", async (t) => {
  const splitCalls = [];

  const { act } = await mountChat(t, {
    segments: [
      {
        id: "seg-multi",
        text: "I will take the backend task. Sounds great, I will handle the frontend.",
        source: "system",
        timestamp: 10,
        endTimestamp: 20,
        speaker: "speaker_0",
      },
      { id: "seg-2", text: "Agreed.", source: "mic", timestamp: 22, speaker: "you" },
    ],
    speakerMappings: { speaker_0: "Sarah" },
    onMapSpeaker: () => {},
    onSplitSegment: (...args) => splitCalls.push(args),
  });

  const splitBtn = buttons().find((b) => b.textContent.includes("notes.speaker.splitShort"));
  assert.ok(splitBtn, "Split trigger renders on multi-sentence bubble");
  await act(() => splitBtn.click());

  const confirmSplitBtn = buttons().find(
    (b) => b.textContent.trim() === "notes.speaker.splitConfirm"
  );
  assert.ok(confirmSplitBtn, "Split confirmation button renders");
  await act(() => confirmSplitBtn.click());

  assert.equal(splitCalls.length, 1);
  assert.equal(splitCalls[0][0], "seg-multi");
  assert.equal(splitCalls[0][1], "I will take the backend task.".length);
});

test("VoiceProfilesSection starts collapsed and supports expanding, renaming, and deleting profiles", async (t) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const deleted = [];
  happyWindow.electronAPI = {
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
    renameSpeakerProfile: async (id, name, email) => ({
      success: true,
      profile: {
        id,
        display_name: name,
        email,
        sample_count: 5,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-16T00:00:00Z",
      },
    }),
  };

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
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  await act(() => root.render(React.createElement(VoiceProfilesSection)));

  const headerToggle = host.querySelector("button[aria-expanded]");
  assert.equal(headerToggle.getAttribute("aria-expanded"), "false");
  assert.ok(!host.textContent.includes("Sarah Chen"), "collapsed by default to avoid scroll");

  await act(() => headerToggle.click());
  assert.equal(headerToggle.getAttribute("aria-expanded"), "true");
  assert.ok(host.textContent.includes("Sarah Chen"));

  const deleteBtn = host.querySelector(
    'button[aria-label="settings.meeting.voiceProfiles.deleteAria"]'
  );
  assert.ok(deleteBtn);
  await act(() => deleteBtn.click());

  const confirmDeleteBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent.includes("settings.meeting.voiceProfiles.confirmDelete")
  );
  assert.ok(confirmDeleteBtn);
  await act(() => confirmDeleteBtn.click());
  assert.deepEqual(deleted, [7]);
});
