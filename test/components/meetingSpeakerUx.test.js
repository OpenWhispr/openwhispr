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
  const rerender = (nextProps) =>
    act(() => root.render(React.createElement(mod.MeetingTranscriptChat, nextProps)));
  return { act, host, rerender };
}

const buttons = () => [...happyWindow.document.querySelectorAll("button")];
const SPLIT_EDITOR = '[role="group"][aria-label="notes.speaker.splitTurnAction"]';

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

  // Open the split editor on seg-1: suggested candidate shows "Marcus?", preview doesn't bisect surrogate pairs.
  const splitBtn = buttons().find((b) => b.textContent.includes("notes.speaker.splitShort"));
  await act(() => splitBtn.click());

  const editor = happyWindow.document.querySelector(SPLIT_EDITOR);
  assert.ok(editor, "split editor renders in the transcript row");
  assert.ok(editor.textContent.includes("Marcus?"), "suggested split candidate renders ?");
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      editor.textContent
    ),
    "split point previews never contain unpaired surrogate halves"
  );

  // Every split point stays a button with aria-pressed so clicking a point keeps focus in the editor.
  const splitPointButtons = [...editor.querySelectorAll("button[aria-label]")];
  assert.equal(splitPointButtons.length, 2, "one button per split point");
  assert.equal(splitPointButtons[0].getAttribute("aria-pressed"), "true");
  assert.equal(splitPointButtons[1].getAttribute("aria-pressed"), "false");
  await act(() => {
    splitPointButtons[1].focus();
    splitPointButtons[1].click();
  });
  assert.equal(splitPointButtons[1].getAttribute("aria-pressed"), "true");
  assert.ok(
    editor.contains(happyWindow.document.activeElement),
    "activating a split point keeps focus inside the editor"
  );

  const confirmSplitBtn = buttons().find(
    (b) => b.textContent.trim() === "notes.speaker.splitConfirm"
  );
  await act(() => confirmSplitBtn.click());

  assert.equal(splitCalls.length, 1);
  assert.equal(
    splitCalls[0][1],
    emojiText.indexOf("Second sentence.") + "Second sentence.".length,
    "the split is made at the chosen point"
  );
  assert.equal(splitCalls[0][2].speakerId, "speaker_1");
  assert.equal(splitCalls[0][2].isMapped, false);
  assert.equal(splitCalls[0][2].suggestedName, "Marcus");
  assert.equal(splitCalls[0][2].suggestedProfileId, 12);
});

test("split editor manages focus from Split and SpeakerPicker, ignores IME Escape, and recovers from candidate changes", async (t) => {
  const splitCalls = [];
  const baseProps = {
    segments: [
      { id: "seg-0", text: "Let us get started.", source: "mic", timestamp: 5, speaker: "you" },
      {
        id: "seg-1",
        text: "I will take the backend. And I will take the frontend. Then we verify.",
        source: "system",
        timestamp: 10,
        speaker: "speaker_0",
      },
      { id: "seg-2", text: "Sounds good.", source: "system", timestamp: 20, speaker: "speaker_1" },
    ],
    speakerMappings: { speaker_1: "Bob" },
    onMapSpeaker: () => {},
    onSplitSegment: (...args) => splitCalls.push(args),
  };
  const { act, rerender } = await mountChat(t, baseProps);

  const splitBtn = buttons().find((b) => b.textContent.includes("notes.speaker.splitShort"));
  await act(() => splitBtn.click());

  const editor = happyWindow.document.querySelector(SPLIT_EDITOR);
  assert.ok(editor.contains(happyWindow.document.activeElement), "focus moves into the editor");

  // On a remote bubble, another remote speaker ("Bob") is preselected ahead of "You".
  const bobPill = [...editor.querySelectorAll("button[aria-pressed]")].find(
    (b) => !b.hasAttribute("aria-label") && b.textContent.includes("Bob")
  );
  assert.equal(
    bobPill?.getAttribute("aria-pressed"),
    "true",
    "remote candidate preselected over You"
  );

  // IME composition Escape must not cancel the editor.
  await act(() => {
    const ev = new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    Object.defineProperty(ev, "isComposing", { value: true });
    happyWindow.document.activeElement.dispatchEvent(ev);
  });
  assert.ok(happyWindow.document.querySelector(SPLIT_EDITOR), "composing Escape keeps editor open");

  // Clicking another "|" split point keeps focus inside the editor so Escape still cancels.
  const pointButtons = [...editor.querySelectorAll("button[aria-label]")];
  await act(() => {
    pointButtons[1].focus();
    pointButtons[1].click();
  });
  assert.ok(editor.contains(happyWindow.document.activeElement));

  // If the selected candidate speaker ("Bob") is renamed while open, the editor falls back cleanly instead of disabling Confirm.
  await rerender({ ...baseProps, speakerMappings: { speaker_1: "Maya" } });
  const mayaPill = [...editor.querySelectorAll("button[aria-pressed]")].find(
    (b) => !b.hasAttribute("aria-label") && b.textContent.includes("Maya")
  );
  assert.ok(mayaPill, "renamed candidate pill renders");
  assert.equal(mayaPill.getAttribute("aria-pressed"), "true");
  const confirmBtn = [...editor.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "notes.speaker.splitConfirm"
  );
  assert.equal(confirmBtn.disabled, false, "Confirm stays enabled after candidate key changes");

  await act(() =>
    happyWindow.document.activeElement.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  assert.equal(happyWindow.document.querySelector(SPLIT_EDITOR), null, "Escape closes the editor");
  assert.equal(happyWindow.document.activeElement, splitBtn, "focus returns to the Split toggle");

  // Opening via SpeakerPicker -> "Split this turn..." keeps focus in the editor after Radix popover close cleanup.
  const speakerChip = buttons().find((b) => b.textContent.trim() === "notes.speaker.label");
  assert.ok(speakerChip);
  await act(() => speakerChip.click());
  const splitMenuItem = buttons().find((b) =>
    b.textContent.includes("notes.speaker.splitTurnAction")
  );
  assert.ok(splitMenuItem);
  await act(() => splitMenuItem.click());
  const editorFromMenu = happyWindow.document.querySelector(SPLIT_EDITOR);
  assert.ok(editorFromMenu, "editor opens from speaker menu");
  assert.ok(
    editorFromMenu.contains(happyWindow.document.activeElement),
    "focus stays in split editor after Radix popover unmount"
  );

  // While already in split mode, the speaker menu must not offer a redundant "Split this turn..." item.
  await act(() => speakerChip.click());
  const redundantSplitItem = buttons().find((b) =>
    b.textContent.includes("notes.speaker.splitTurnAction")
  );
  assert.equal(redundantSplitItem, undefined, "Split menu item hidden while split editor is open");

  // Confirming a 2-sentence split unmounts the Split trigger and hands focus to the outer row wrapper
  // (outside .group), without making plain bubble text focusable on click.
  const twoSentenceProps = {
    segments: [
      {
        id: "seg-1",
        text: "First part. Second part.",
        source: "system",
        timestamp: 10,
        speaker: "speaker_0",
      },
      { id: "seg-2", text: "Reply.", source: "system", timestamp: 20, speaker: "speaker_1" },
    ],
    speakerMappings: { speaker_1: "Maya" },
    onMapSpeaker: () => {},
    onSplitSegment: (...args) => splitCalls.push(args),
  };
  await rerender(twoSentenceProps);
  const confirmTwoBtn = [...happyWindow.document.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "notes.speaker.splitConfirm"
  );
  assert.ok(confirmTwoBtn);
  await act(async () => {
    confirmTwoBtn.click();
    await rerender({
      ...twoSentenceProps,
      segments: [
        { id: "seg-1", text: "First part.", source: "system", timestamp: 10, speaker: "speaker_0" },
        {
          id: "seg-1b",
          text: "Second part.",
          source: "system",
          timestamp: 15,
          speaker: "speaker_1",
        },
        twoSentenceProps.segments[1],
      ],
    });
    await new Promise((resolve) => happyWindow.requestAnimationFrame(resolve));
  });
  assert.equal(splitCalls.length, 1);
  assert.notEqual(
    happyWindow.document.activeElement,
    happyWindow.document.body,
    "focus does not drop to body when 2-sentence split unmounts Split trigger"
  );
  assert.equal(
    happyWindow.document.activeElement.classList.contains("group"),
    false,
    "focus target stays outside .group so group-focus-within never sticks headers open"
  );
  assert.equal(
    happyWindow.document.querySelector(".group")?.hasAttribute("tabindex"),
    false,
    ".group itself is never pointer-focusable"
  );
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

test("R3-M7: multi-cluster SpeakerLabel merge invokes onMergeRosterEntry instead of single-cluster onMergeSpeakers", async (t) => {
  const mergedEntries = [];
  const mergedSingle = [];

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
      {
        id: "s3",
        text: "Bob speaking here.",
        source: "system",
        timestamp: 3,
        speaker: "speaker_2",
        speakerName: "Bob",
      },
    ],
    speakerMappings: {},
    onMapSpeaker: () => {},
    onMergeSpeakers: (...args) => mergedSingle.push(args),
    onMergeRosterEntry: (...args) => mergedEntries.push(args),
  });

  // Open the inline bubble SpeakerLabel for Sarah (not the roster chip, which shows "(2)").
  const sarahBubbleBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "Sarah"
  );
  assert.ok(sarahBubbleBtn, "inline SpeakerLabel renders for Sarah");
  await act(() => sarahBubbleBtn.click());

  const mergeBtn = buttons().find((b) => b.textContent.includes("notes.speaker.mergeWith"));
  assert.ok(mergeBtn, "Merge with action renders inside inline SpeakerLabel popover");
  await act(() => mergeBtn.click());

  const bobTarget = [...happyWindow.document.querySelectorAll('[role="dialog"] button')].find(
    (b) => b.textContent.includes("Bob") && b.textContent.includes("(1)")
  );
  assert.ok(bobTarget, "Bob appears as merge target");
  await act(() => bobTarget.click());

  assert.equal(mergedSingle.length, 0, "does not call single-cluster onMergeSpeakers");
  assert.equal(mergedEntries.length, 1, "calls onMergeRosterEntry for multi-cluster label");
  assert.deepEqual(mergedEntries[0][0].speakerIds.sort(), ["override_1", "speaker_0"]);
  assert.equal(mergedEntries[0][1].speakerId, "speaker_2");
});

test("R3-L10: splitOpen and contactOpen reset when canSplit or canAddContact flips to false", async (t) => {
  const baseProps = {
    segments: [
      {
        id: "s1",
        text: "First Sarah line.",
        source: "system",
        timestamp: 1,
        speaker: "speaker_0",
        speakerName: "Sarah",
      },
      {
        id: "s2",
        text: "Sentence one here. Sentence two here.",
        source: "system",
        timestamp: 2,
        speaker: "speaker_0",
        speakerName: "Sarah",
      },
    ],
    speakerMappings: { speaker_0: "Sarah" },
    speakerProfiles: [{ id: 10, display_name: "Sarah", email: null }],
    isRecording: false,
    onMapSpeaker: () => {},
    onSplitSegment: () => {},
    onAttachSpeakerEmail: () => {},
  };

  const { act, host, rerender } = await mountChat(t, baseProps);

  const sarahButtons = [...host.querySelectorAll("button")].filter(
    (b) => b.textContent.trim() === "Sarah"
  );
  const sameSpeakerWrapper = sarahButtons[1].closest(".grid");

  // Open the split editor on the sameSpeaker row -> wrapper pins open.
  const splitBtn = [...sameSpeakerWrapper.querySelectorAll("button")].find((b) =>
    b.textContent.includes("notes.speaker.splitShort")
  );
  assert.ok(splitBtn);
  await act(() => splitBtn.click());
  assert.ok(
    sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "sameSpeaker row pins open while the split editor is open"
  );

  // Flip isRecording=true (so canSplit becomes false) -> label unpins immediately and resets splitOpen.
  await rerender({ ...baseProps, isRecording: true });
  assert.ok(
    !sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "sameSpeaker row unpins when canSplit flips to false"
  );

  // Flip isRecording=false again -> the split editor must remain closed (did not stay stuck open).
  await rerender({ ...baseProps, isRecording: false });
  assert.ok(
    !sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "splitOpen was reset so row stays unpinned when canSplit returns to true"
  );

  // Open Add contact popover on sameSpeaker row -> wrapper pins open.
  const addContactBtn = [...sameSpeakerWrapper.querySelectorAll("button")].find((b) =>
    b.textContent.includes("notes.speaker.addContact")
  );
  assert.ok(addContactBtn);
  await act(() => addContactBtn.click());
  assert.ok(
    sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "sameSpeaker row pins open while contact popover is open"
  );

  // Attach email (so canAddContact flips to false and AddContactButton unmounts) -> row unpins.
  await rerender({
    ...baseProps,
    speakerProfiles: [{ id: 10, display_name: "Sarah", email: "sarah@acme.com" }],
  });
  assert.ok(
    !sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "sameSpeaker row unpins when canAddContact flips to false"
  );

  // If email is removed again, contactOpen was reset so row stays unpinned.
  await rerender(baseProps);
  assert.ok(
    !sameSpeakerWrapper.className.includes("grid-rows-[1fr] opacity-100 pointer-events-auto"),
    "contactOpen was reset so row stays unpinned when canAddContact returns to true"
  );
});

test("live recording enables turn-scope control and defaults scope to This turn on confirmed user-named clusters while keeping All turns on unnamed clusters", async (t) => {
  const mapCalls = [];
  const singleAssignCalls = [];

  // 1) Unnamed cluster during live recording: scopeControl is active and defaults to "all".
  const { act, host, rerender } = await mountChat(t, {
    isRecording: true,
    segments: [
      {
        id: "t1",
        text: "Hey Chad, ready?",
        source: "system",
        timestamp: 1000,
        speaker: "speaker_0",
      },
      { id: "t2", text: "Yeah, ship it.", source: "system", timestamp: 2500, speaker: "speaker_0" },
    ],
    speakerMappings: {},
    speakerProfiles: [
      { id: 1, display_name: "Josh", email: "josh@acme.com" },
      { id: 2, display_name: "Chad", email: "chad@acme.com" },
    ],
    onMapSpeaker: (...args) => mapCalls.push(args),
    onAssignSegment: (...args) => singleAssignCalls.push(args),
  });

  const unnamedChips = [...host.querySelectorAll("button")].filter(
    (b) => b.textContent.trim() === "notes.speaker.label"
  );
  await act(() => unnamedChips[0].click());

  let radios = [...happyWindow.document.querySelectorAll('[role="radio"]')];
  assert.equal(radios.length, 2, "scope toggle is available even while isRecording is true");
  assert.equal(
    radios[0].getAttribute("aria-checked"),
    "true",
    "unnamed cluster defaults to All turns"
  );

  const joshOption = buttons().find((b) => b.textContent.includes("Josh"));
  await act(() => joshOption.click());
  assert.equal(mapCalls.length, 1);
  assert.equal(mapCalls[0][0], "speaker_0");
  assert.equal(mapCalls[0][1], "Josh");

  // 2) Once the cluster is user-named "Josh", clicking turn 2 defaults scope to "single" ("This turn")
  // so rapid back-to-back handoff to "Chad" never overwrites Josh's cluster!
  await rerender({
    isRecording: true,
    segments: [
      {
        id: "t1",
        text: "Hey Chad, ready?",
        source: "system",
        timestamp: 1000,
        speaker: "speaker_0",
        speakerName: "Josh",
        speakerNameFromUser: true,
      },
      {
        id: "t2",
        text: "Yeah, ship it.",
        source: "system",
        timestamp: 2500,
        speaker: "speaker_0",
        speakerName: "Josh",
        speakerNameFromUser: true,
      },
    ],
    speakerMappings: { speaker_0: "Josh" },
    speakerProfiles: [
      { id: 1, display_name: "Josh", email: "josh@acme.com" },
      { id: 2, display_name: "Chad", email: "chad@acme.com" },
    ],
    onMapSpeaker: (...args) => mapCalls.push(args),
    onAssignSegment: (...args) => singleAssignCalls.push(args),
  });

  const joshChips = [...host.querySelectorAll("button")].filter(
    (b) => b.textContent.trim() === "Josh"
  );
  await act(() => joshChips[1].click());

  radios = [...happyWindow.document.querySelectorAll('[role="radio"]')];
  assert.equal(radios.length, 2);
  assert.equal(radios[0].getAttribute("aria-checked"), "false");
  assert.equal(
    radios[1].getAttribute("aria-checked"),
    "true",
    "confirmed user-named cluster defaults to This turn"
  );

  const chadOption = buttons().find((b) => b.textContent.includes("Chad"));
  await act(() => chadOption.click());
  assert.equal(mapCalls.length, 1, "All turns onMapSpeaker was NOT called");
  assert.equal(singleAssignCalls.length, 1, "This turn routed to onAssignSegment");
  assert.deepEqual(singleAssignCalls[0], ["t2", "Chad", "chad@acme.com", 2]);
});
