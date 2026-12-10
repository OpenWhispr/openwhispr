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

test("H15 & L14: suggested speakers render ? in merge/split pickers, split preserves suggestion metadata and avoids emoji bisection", async (t) => {
  const splitCalls = [];
  const emojiText = `${"🚀".repeat(20)} First sentence. ${"🎉".repeat(25)} Second sentence. Third sentence.`;

  const { act } = await mountChat(t, {
    segments: [
      {
        id: "seg-1",
        text: emojiText,
        source: "system",
        timestamp: 10,
        endTimestamp: 30,
        speaker: "speaker_0",
      },
      {
        id: "seg-2",
        text: "Sounds good to me.",
        source: "system",
        timestamp: 35,
        speaker: "speaker_1",
        suggestedName: "Marcus",
        suggestedProfileId: 12,
      },
    ],
    speakerMappings: { speaker_0: "Sarah" },
    onMapSpeaker: () => {},
    onMergeSpeakers: () => {},
    onSplitSegment: (...args) => splitCalls.push(args),
  });

  // Open Sarah's roster chip and expand Merge with -> suggested target shows "Marcus?".
  const sarahRosterBtn = buttons().find(
    (b) => b.textContent.includes("Sarah") && b.textContent.includes("(1)")
  );
  assert.ok(sarahRosterBtn);
  await act(() => sarahRosterBtn.click());
  const mergeBtn = buttons().find((b) => b.textContent.includes("notes.speaker.mergeWith"));
  await act(() => mergeBtn.click());
  const mergeTarget = [...happyWindow.document.querySelectorAll('[role="dialog"] button')].find(
    (b) => b.textContent.includes("Marcus?")
  );
  assert.ok(mergeTarget, "unmapped suggested merge target renders ? indicator");

  // Open Split popover on seg-1: suggested candidate shows "Marcus?", preview doesn't bisect surrogate pairs.
  const splitBtn = buttons().find((b) => b.textContent.includes("notes.speaker.splitShort"));
  await act(() => splitBtn.click());

  const dialog = happyWindow.document.querySelector('[role="dialog"]');
  assert.ok(dialog.textContent.includes("Marcus?"), "suggested split candidate renders ?");
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      dialog.textContent
    ),
    "split point previews never contain unpaired surrogate halves"
  );

  const confirmSplitBtn = buttons().find(
    (b) => b.textContent.trim() === "notes.speaker.splitConfirm"
  );
  await act(() => confirmSplitBtn.click());

  assert.equal(splitCalls.length, 1);
  assert.equal(splitCalls[0][2].speakerId, "speaker_1");
  assert.equal(splitCalls[0][2].isMapped, false);
  assert.equal(splitCalls[0][2].suggestedName, "Marcus");
  assert.equal(splitCalls[0][2].suggestedProfileId, 12);
});

test("H16, M12a & L14: sameSpeaker row stays expanded while popover is open, multi-cluster label routes to onRenameRosterEntry, radiogroup supports Arrow keys, and synthetic recording badge is non-interactive", async (t) => {
  const renamedEntries = [];
  const mapCalls = [];

  const { act, host } = await mountChat(t, {
    segments: [
      {
        id: "s1",
        text: "First Sarah turn.",
        source: "system",
        timestamp: 1,
        speaker: "speaker_0",
        speakerName: "Sarah",
      },
      {
        id: "s2",
        text: "Second Sarah turn from override cluster.",
        source: "system",
        timestamp: 2,
        speaker: "override_1",
        speakerName: "Sarah",
      },
    ],
    speakerMappings: {},
    speakerProfiles: [{ id: 5, display_name: "Sarah Chen", email: "sarah@acme.com" }],
    onMapSpeaker: (...args) => mapCalls.push(args),
    onRenameRosterEntry: (...args) => renamedEntries.push(args),
    onAssignSegment: () => {},
  });

  // The second row is a sameSpeaker row: its wrapper has group-focus-within classes before opening.
  const sarahButtons = [...host.querySelectorAll("button")].filter(
    (b) => b.textContent.trim() === "Sarah"
  );
  assert.equal(sarahButtons.length, 2);
  const sameSpeakerWrapper = sarahButtons[1].closest(".grid");
  assert.ok(
    sameSpeakerWrapper.className.includes("group-focus-within:grid-rows-[1fr]"),
    "sameSpeaker wrapper supports keyboard focus reveal"
  );

  // Opening the popover on the sameSpeaker row pins the wrapper open.
  await act(() => sarahButtons[1].click());
  assert.ok(
    sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "sameSpeaker wrapper stays expanded while speaker popover is open"
  );

  // Radiogroup supports ArrowRight / ArrowLeft keyboard navigation.
  const radiogroup = happyWindow.document.querySelector('[role="radiogroup"]');
  assert.ok(radiogroup, "scope radiogroup renders for multi-cluster roster entry");
  const radios = [...radiogroup.querySelectorAll('[role="radio"]')];
  assert.equal(radios[0].getAttribute("aria-checked"), "true");
  await act(() =>
    radiogroup.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    )
  );
  assert.equal(radios[1].getAttribute("aria-checked"), "true");
  await act(() =>
    radiogroup.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    )
  );
  assert.equal(radios[0].getAttribute("aria-checked"), "true");

  // Choosing "Sarah Chen" in "All turns" routes through onRenameRosterEntry with both cluster IDs.
  const sarahChenBtn = buttons().find((b) => b.textContent.includes("Sarah Chen"));
  await act(() => sarahChenBtn.click());
  assert.equal(mapCalls.length, 0);
  assert.equal(renamedEntries.length, 1);
  assert.deepEqual(renamedEntries[0][0].speakerIds.sort(), ["override_1", "speaker_0"]);
  assert.equal(renamedEntries[0][1], "Sarah Chen");

  // Synthetic-only roster chip renders as non-interactive badge during recording.
  const { host: recHost } = await mountChat(t, {
    isRecording: true,
    segments: [{ id: "u1", text: "Unassigned remote audio.", source: "system", timestamp: 5 }],
    onMapSpeaker: () => {},
  });
  const syntheticButton = [...recHost.querySelectorAll("button")].find((b) =>
    b.textContent.includes("(1)")
  );
  assert.equal(
    syntheticButton,
    undefined,
    "synthetic-only roster chip is not a button while recording"
  );
  assert.ok(
    recHost.textContent.includes("(1)"),
    "synthetic-only roster chip still renders as badge"
  );
});
