const test = require("node:test");
const assert = require("node:assert/strict");

async function loadRosterUtils() {
  return import("../../src/utils/speakerRoster.ts");
}

test("extractMeetingSpeakerRoster returns empty when transcript has no remote or diarized speakers", async () => {
  const { extractMeetingSpeakerRoster } = await loadRosterUtils();
  const result = extractMeetingSpeakerRoster({
    segments: [
      { id: "1", text: "Just me dictating a memo.", source: "mic", timestamp: 1 },
      { id: "2", text: "Second line from mic.", source: "mic", timestamp: 5, speaker: "you" },
    ],
    youLabel: "You",
    recorderLabel: "You",
    formatSpeakerNumber: (n) => `Speaker ${n}`,
  });

  assert.equal(result.hasRemoteOrDiarizedSpeakers, false);
  assert.deepEqual(result.entries, []);
});

test("extractMeetingSpeakerRoster selects representative quote, counts turns, and formats timestamps", async () => {
  const { extractMeetingSpeakerRoster } = await loadRosterUtils();
  const result = extractMeetingSpeakerRoster({
    segments: [
      {
        id: "m1",
        text: "Hey everyone, thanks for joining.",
        source: "mic",
        timestamp: 5,
        speaker: "you",
      },
      { id: "s1", text: "Yeah.", source: "system", timestamp: 12, speaker: "speaker_0" },
      {
        id: "s2",
        text: "We should finalize the Q3 launch milestones before Friday afternoon.",
        source: "system",
        timestamp: 45,
        speaker: "speaker_0",
      },
      { id: "s3", text: "Sounds good.", source: "system", timestamp: 70, speaker: "speaker_0" },
      {
        id: "s4",
        text: "I can take ownership of the API migration checklist.",
        source: "system",
        timestamp: 95,
        speaker: "speaker_1",
        suggestedName: "Marcus",
        suggestedProfileId: 12,
      },
    ],
    speakerMappings: { speaker_0: "Sarah" },
    youLabel: "You",
    recorderLabel: "You",
    formatSpeakerNumber: (n) => `Speaker ${n}`,
  });

  assert.equal(result.hasRemoteOrDiarizedSpeakers, true);
  assert.equal(result.entries.length, 3);

  const [selfEntry, sarah, marcus] = result.entries;
  assert.equal(selfEntry.isSelf, true);
  assert.equal(selfEntry.displayName, "You");
  assert.equal(selfEntry.turnCount, 1);

  assert.equal(sarah.displayName, "Sarah");
  assert.equal(sarah.isMapped, true);
  assert.equal(sarah.turnCount, 3);
  assert.equal(
    sarah.representativeQuote,
    "We should finalize the Q3 launch milestones before Friday afternoon."
  );
  assert.equal(sarah.formattedFirstTimestamp, "0:12");

  assert.equal(marcus.displayName, "Marcus");
  assert.equal(marcus.isSuggested, true);
  assert.equal(marcus.suggestedProfileId, 12);
  assert.equal(marcus.formattedFirstTimestamp, "1:35");
  assert.equal(result.turnCountBySpeakerId.get("speaker_0"), 3);
});

test("formatSpeakerTimestamp handles epoch milliseconds relative to meeting start", async () => {
  const { formatSpeakerTimestamp } = await loadRosterUtils();
  const start = 1760000000000;
  assert.equal(formatSpeakerTimestamp(start + 125_000, start), "2:05");
  assert.equal(formatSpeakerTimestamp(3665, undefined), "1:01:05");
  assert.equal(formatSpeakerTimestamp(start + 5000, undefined), null);
});

test("mergeSpeakerSegments merges over-split cluster into mapped or unmapped target", async () => {
  const { mergeSpeakerSegments } = await loadRosterUtils();
  const segments = [
    { id: "1", text: "Hello", source: "system", speaker: "speaker_0", speakerName: "Sarah" },
    { id: "2", text: "Wait a second", source: "system", speaker: "speaker_3" },
    { id: "3", text: "Another line", source: "system", speaker: "speaker_1" },
  ];

  const mergedNamed = mergeSpeakerSegments(segments, "speaker_3", {
    speakerId: "speaker_0",
    displayName: "Sarah",
    isMapped: true,
  });
  assert.equal(mergedNamed[1].speaker, "speaker_0");
  assert.equal(mergedNamed[1].speakerName, "Sarah");
  assert.equal(mergedNamed[1].speakerLocked, true);
  assert.equal(mergedNamed[2].speaker, "speaker_1");

  const mergedUnmapped = mergeSpeakerSegments(segments, "speaker_3", {
    speakerId: "speaker_1",
    displayName: "Speaker 2",
    isMapped: false,
  });
  assert.equal(mergedUnmapped[1].speaker, "speaker_1");
  assert.equal(mergedUnmapped[1].speakerName, undefined);
  assert.equal(mergedUnmapped[1].speakerLocked, false);
});

test("findSentenceSplitPoints skips abbreviations and finds natural sentence boundaries", async () => {
  const { findSentenceSplitPoints } = await loadRosterUtils();

  const withAbbr = findSentenceSplitPoints(
    "Dr. Smith sent the e.g. draft yesterday. Can you review it today? Yes, I will!"
  );
  assert.equal(withAbbr.length, 2);
  assert.equal(withAbbr[0].before, "Dr. Smith sent the e.g. draft yesterday.");
  assert.equal(withAbbr[0].after, "Can you review it today? Yes, I will!");
  assert.equal(
    withAbbr[1].before,
    "Dr. Smith sent the e.g. draft yesterday. Can you review it today?"
  );
  assert.equal(withAbbr[1].after, "Yes, I will!");

  assert.deepEqual(findSentenceSplitPoints("Just one single sentence."), []);

  const cjk = findSentenceSplitPoints("最初の文です。次の人の発言です。");
  assert.equal(cjk.length, 1);
  assert.equal(cjk[0].before, "最初の文です。");
  assert.equal(cjk[0].after, "次の人の発言です。");
});

test("splitTranscriptSegment splits a multi-sentence turn and interpolates timestamps", async () => {
  const { findSentenceSplitPoints, splitTranscriptSegment } = await loadRosterUtils();
  const segments = [
    {
      id: "seg-1",
      text: "First speaker finishes here. Second speaker starts right away.",
      source: "system",
      timestamp: 10,
      endTimestamp: 20,
      speaker: "speaker_0",
      speakerName: "Sarah",
    },
    { id: "seg-2", text: "Later turn.", source: "mic", timestamp: 25, speaker: "you" },
  ];

  const [point] = findSentenceSplitPoints(segments[0].text);
  const split = splitTranscriptSegment(
    segments,
    "seg-1",
    point.index,
    { speakerId: "speaker_1", speakerName: "Alex" },
    () => "seg-1-part2"
  );

  assert.equal(split.length, 3);
  assert.equal(split[0].id, "seg-1");
  assert.equal(split[0].text, "First speaker finishes here.");
  assert.equal(split[0].speakerName, "Sarah");
  assert.ok(split[0].endTimestamp > 10 && split[0].endTimestamp < 20);

  assert.equal(split[1].id, "seg-1-part2");
  assert.equal(split[1].text, "Second speaker starts right away.");
  assert.equal(split[1].speaker, "speaker_1");
  assert.equal(split[1].speakerName, "Alex");
  assert.equal(split[1].speakerLocked, true);
  assert.equal(split[1].timestamp, split[0].endTimestamp);
  assert.equal(split[1].endTimestamp, 20);
  assert.equal(split[2].id, "seg-2");
});

test("summary speaker replacement preserves HTML tags, Markdown URLs, and updates @mention chips", async () => {
  const { isLikelyEmail, summaryMentionsSpeaker, replaceSpeakerNameInSummary, queueSpeakerRename } =
    await loadRosterUtils();

  assert.equal(isLikelyEmail("sarah@acme.com"), true);
  assert.equal(isLikelyEmail("Sarah @ Acme Inc."), false);

  const summary =
    '<p data-speaker="Speaker 1"><strong>Speaker 1</strong> agreed with Speaker 10, and Speaker 1\'s proposal passed.</p>';

  assert.equal(summaryMentionsSpeaker(summary, "Speaker 1"), true);
  assert.equal(summaryMentionsSpeaker(summary, "Speaker 2"), false);
  assert.equal(summaryMentionsSpeaker("Speaker 10 spoke.", "Speaker 1"), false);

  const { content, replacedCount } = replaceSpeakerNameInSummary(summary, [
    { from: "Speaker 1", to: "Sarah" },
  ]);
  assert.equal(replacedCount, 2);
  assert.equal(
    content,
    '<p data-speaker="Speaker 1"><strong>Sarah</strong> agreed with Speaker 10, and Sarah\'s proposal passed.</p>'
  );

  const mdSummary = "- [ ] Ship API — [@Sar](mention:Sar), [Docs](https://acme.com/Sar)";
  assert.equal(summaryMentionsSpeaker(mdSummary, "Sar"), true);
  const mdReplaced = replaceSpeakerNameInSummary(mdSummary, [{ from: "Sar", to: "Sarah Chen" }]);
  assert.equal(
    mdReplaced.content,
    "- [ ] Ship API — [@Sarah Chen](mention:Sarah%20Chen), [Docs](https://acme.com/Sar)"
  );

  let queue = queueSpeakerRename([], "Speaker 1", "Sar");
  queue = queueSpeakerRename(queue, "Sar", "Sarah");
  assert.deepEqual(queue, [{ from: "Speaker 1", to: "Sarah" }]);
  queue = queueSpeakerRename(queue, "Sarah", "Speaker 1");
  assert.deepEqual(queue, []);

  // Swapping two names simultaneously must not double-replace either speaker.
  const swapped = replaceSpeakerNameInSummary("Alice handed off to Bob.", [
    { from: "Alice", to: "Bob" },
    { from: "Bob", to: "Alice" },
  ]);
  assert.equal(swapped.content, "Bob handed off to Alice.");
  assert.equal(swapped.replacedCount, 2);
});

test("splitTranscriptSegment assigns a distinct speaker id when splitting to a custom speaker name", async () => {
  const { findSentenceSplitPoints, splitTranscriptSegment } = await loadRosterUtils();
  const segments = [
    {
      id: "seg-1",
      text: "First speaker finishes here. Second speaker starts right away.",
      source: "system",
      timestamp: 10,
      endTimestamp: 20,
      speaker: "speaker_0",
      speakerName: "Sarah",
    },
  ];
  const [point] = findSentenceSplitPoints(segments[0].text);
  const split = splitTranscriptSegment(
    segments,
    "seg-1",
    point.index,
    { speakerName: "Guest" },
    () => "seg-1-custom"
  );
  assert.equal(split[0].speaker, "speaker_0");
  assert.equal(split[1].speaker, "split_seg-1-custom");
  assert.equal(split[1].speakerName, "Guest");
});

test("splitTranscriptSegment into an unnamed cluster leaves speakerName unset so placeholder is not locked", async () => {
  const { findSentenceSplitPoints, splitTranscriptSegment } = await loadRosterUtils();
  const segments = [
    {
      id: "seg-1",
      text: "First speaker finishes here. Second speaker starts right away.",
      source: "system",
      timestamp: 10,
      endTimestamp: 20,
      speaker: "speaker_0",
      speakerName: "Sarah",
    },
  ];
  const [point] = findSentenceSplitPoints(segments[0].text);
  const split = splitTranscriptSegment(
    segments,
    "seg-1",
    point.index,
    { speakerId: "speaker_2", speakerName: "Speaker 3", isMapped: false },
    () => "seg-1-unnamed"
  );
  assert.equal(split[1].speaker, "speaker_2");
  assert.equal(split[1].speakerName, undefined);
  assert.equal(split[1].speakerLocked, false);
});

test("summary speaker sync drops stale emails on renamed mentions and avoids blind pronoun replacement", async () => {
  const { summaryMentionsSpeaker, replaceSpeakerNameInSummary } = await loadRosterUtils();

  // Renaming Alice to Bob without Bob's email must NOT keep Alice's email in the mention chip
  const emailSummary = "Action for [@Alice](mention:alice@acme.com) on Q4 launch.";
  const withoutEmail = replaceSpeakerNameInSummary(emailSummary, [{ from: "Alice", to: "Bob" }]);
  assert.equal(withoutEmail.content, "Action for Bob on Q4 launch.");

  const withNewEmail = replaceSpeakerNameInSummary(emailSummary, [
    { from: "Alice", to: "Bob", email: "bob@acme.com" },
  ]);
  assert.equal(withNewEmail.content, "Action for [@Bob](mention:bob%40acme.com) on Q4 launch.");

  // "Thank You all" must never become "Thank Chad all", while "**You:**" prefix still updates
  assert.equal(summaryMentionsSpeaker("Thank You all for joining!", "You"), false);
  const prose = replaceSpeakerNameInSummary("Thank You all for joining!\n**You:** Let's ship.", [
    { from: "You", to: "Chad" },
  ]);
  assert.equal(prose.content, "Thank You all for joining!\n**Chad:** Let's ship.");
});

test("queueSpeakerRename preserves two-speaker swaps when speakerKey differs and assigns fallback id to unlabeled system rows", async () => {
  const { extractMeetingSpeakerRoster, queueSpeakerRename, replaceSpeakerNameInSummary } =
    await loadRosterUtils();

  let swappedQueue = queueSpeakerRename([], "Alice", "Bob", null, "speaker_0");
  swappedQueue = queueSpeakerRename(swappedQueue, "Bob", "Alice", null, "speaker_1");
  assert.equal(swappedQueue.length, 2);
  const swappedSummary = replaceSpeakerNameInSummary("Alice greeted Bob.", swappedQueue);
  assert.equal(swappedSummary.content, "Bob greeted Alice.");

  const unlabeled = extractMeetingSpeakerRoster({
    segments: [{ id: "u1", text: "Late remote turn", source: "system", timestamp: 120 }],
    youLabel: "You",
    recorderLabel: "You",
    formatSpeakerNumber: (n) => `Speaker ${n}`,
  });
  assert.equal(unlabeled.entries.length, 1);
  assert.equal(unlabeled.entries[0].speakerId, "unassigned_system");
  assert.deepEqual(unlabeled.entries[0].segmentIds, ["u1"]);
});

test("summary sync matches proper names case-sensitively and numbered placeholders case-insensitively, and excludes synthetic merge targets", async () => {
  const {
    extractMeetingSpeakerRoster,
    getSpeakerMergeTargets,
    isSyntheticSpeakerId,
    queueSpeakerRename,
    replaceSpeakerNameInSummary,
    summaryMentionsSpeaker,
  } = await loadRosterUtils();

  // Proper names ("Will", "May") stay case-sensitive in both detector and replacer,
  // and a longer proper name ("Will May") never swallows a lowercase prefix to skip "May".
  assert.equal(summaryMentionsSpeaker("We will review in may.", "Will"), false);
  assert.equal(summaryMentionsSpeaker("Will will review in May.", "Will"), true);
  const properResult = replaceSpeakerNameInSummary("Will will review with May in may.", [
    { from: "Will", to: "William" },
    { from: "May", to: "Maya" },
  ]);
  assert.equal(properResult.content, "William will review with Maya in may.");
  assert.equal(properResult.replacedCount, 2);

  const overlapResult = replaceSpeakerNameInSummary("will May attend? Will May confirmed.", [
    { from: "Will May", to: "W.M." },
    { from: "May", to: "Maya" },
  ]);
  assert.equal(overlapResult.content, "will Maya attend? W.M. confirmed.");

  // Numbered placeholders (English and localized) match case-insensitively in both detector and replacer.
  assert.equal(summaryMentionsSpeaker("Action item for speaker 1.", "Speaker 1"), true);
  assert.equal(summaryMentionsSpeaker("Aufgabe für sprecher 1.", "Sprecher 1"), true);
  const placeholderResult = replaceSpeakerNameInSummary(
    "Action item for speaker 1 and sprecher 2.",
    [
      { from: "Speaker 1", to: "Alice" },
      { from: "Sprecher 2", to: "Anna" },
    ]
  );
  assert.equal(placeholderResult.content, "Action item for Alice and Anna.");

  // Chained renames using canonical speakerId collapse cleanly to the original label.
  let chained = queueSpeakerRename([], "Speaker 1", "Alice", null, "speaker_0");
  chained = queueSpeakerRename(chained, "Alice", "Alice Smith", "alice@acme.com", "speaker_0");
  assert.equal(chained.length, 1);
  assert.deepEqual(chained[0], {
    from: "Speaker 1",
    to: "Alice Smith",
    email: "alice@acme.com",
    speakerKey: "speaker_0",
  });

  // Synthetic unassigned_* buckets must never appear as merge targets.
  assert.equal(isSyntheticSpeakerId("unassigned_system"), true);
  assert.equal(isSyntheticSpeakerId("speaker_0"), false);
  const roster = extractMeetingSpeakerRoster({
    segments: [
      { id: "s1", text: "Hello", source: "system", speaker: "speaker_0", timestamp: 1 },
      { id: "s2", text: "Late line", source: "system", timestamp: 2 },
    ],
    youLabel: "You",
    recorderLabel: "You",
    formatSpeakerNumber: (n) => `Speaker ${n}`,
  });
  const targetsForSpeaker0 = getSpeakerMergeTargets(roster.entries, "speaker_0", "system");
  assert.deepEqual(targetsForSpeaker0, []);
  const targetsForUnassigned = getSpeakerMergeTargets(
    roster.entries,
    "unassigned_system",
    "system"
  );
  assert.deepEqual(
    targetsForUnassigned.map((t) => t.speakerId),
    ["speaker_0"]
  );
});

test("H14: localized self pronouns stay safe in prose and CJK speaker labels match particles without matching longer numbers", async () => {
  const { summaryMentionsSpeaker, replaceSpeakerNameInSummary } = await loadRosterUtils();

  // Localized self pronouns never match arbitrary prose, only explicit prefixes/mentions.
  for (const [pronoun, prose] of [
    ["Du", "Hast Du das Dokument gesehen?"],
    ["Vous", "Merci à Vous pour la présentation."],
    ["Tú", "Creo que Tú tienes razón."],
    ["Tu", "Se Tu vuoi continuare."],
    ["Você", "Obrigado, Você ajudou muito."],
    ["Вы", "Спасибо, Вы всё объяснили."],
    ["あなた", "それはあなたの意見ですか。"],
    ["你", "谢谢你的反馈。"],
    ["أنت", "شكراً لأن أنت ساعدت."],
  ]) {
    assert.equal(
      summaryMentionsSpeaker(prose, pronoun),
      false,
      `should not match localized pronoun "${pronoun}" in prose`
    );
    const unchanged = replaceSpeakerNameInSummary(prose, [{ from: pronoun, to: "Alex" }]);
    assert.equal(unchanged.replacedCount, 0);
    assert.equal(unchanged.content, prose);
  }

  assert.equal(summaryMentionsSpeaker("**Du:** Wir starten morgen.", "Du"), true);
  assert.equal(summaryMentionsSpeaker("あなた：了解しました。", "あなた"), true);
  const localizedPrefix = replaceSpeakerNameInSummary(
    "Hast Du Zeit?\n**Du:** Ja, morgen.\nあなた：了解。",
    [
      { from: "Du", to: "Lukas" },
      { from: "あなた", to: "田中" },
    ]
  );
  assert.equal(localizedPrefix.content, "Hast Du Zeit?\n**Lukas:** Ja, morgen.\n田中：了解。");
  assert.equal(localizedPrefix.replacedCount, 2);

  // CJK speaker labels match directly before particles/verbs while never matching longer numbers.
  const jaSummary = "話者 1は仕様書を更新します。話者 10はレビューを担当します。";
  assert.equal(summaryMentionsSpeaker(jaSummary, "話者 1"), true);
  assert.equal(summaryMentionsSpeaker("話者 10はレビューを担当します。", "話者 1"), false);
  const jaReplaced = replaceSpeakerNameInSummary(jaSummary, [{ from: "話者 1", to: "佐藤" }]);
  assert.equal(jaReplaced.content, "佐藤は仕様書を更新します。話者 10はレビューを担当します。");
  assert.equal(jaReplaced.replacedCount, 1);

  const zhSummary = "发言者 1表示同意，发言者 12提出补充意见。";
  assert.equal(summaryMentionsSpeaker(zhSummary, "发言者 1"), true);
  assert.equal(summaryMentionsSpeaker("发言者 12提出补充意见。", "发言者 1"), false);
  const zhReplaced = replaceSpeakerNameInSummary(zhSummary, [{ from: "发言者 1", to: "王明" }]);
  assert.equal(zhReplaced.content, "王明表示同意，发言者 12提出补充意见。");
  assert.equal(zhReplaced.replacedCount, 1);
});

test("H15 & M12d: roster exposes summaryLabel without unconfirmed suggestion and split preserves suggestion and clears inherited recorderName", async () => {
  const {
    extractMeetingSpeakerRoster,
    findSentenceSplitPoints,
    getSpeakerMergeTargets,
    splitTranscriptSegment,
  } = await loadRosterUtils();

  const roster = extractMeetingSpeakerRoster({
    segments: [
      { id: "m1", text: "Hello.", source: "mic", speaker: "you", recorderName: "Chad" },
      {
        id: "s1",
        text: "I will own the migration.",
        source: "system",
        speaker: "speaker_1",
        suggestedName: "Marcus",
        suggestedProfileId: 12,
      },
    ],
    youLabel: "You",
    recorderLabel: "You",
    formatSpeakerNumber: (n) => `Speaker ${n}`,
  });

  const marcus = roster.entries.find((e) => e.speakerId === "speaker_1");
  assert.equal(marcus.displayName, "Marcus");
  assert.equal(marcus.summaryLabel, "Speaker 2");
  assert.equal(marcus.isSuggested, true);

  const targets = getSpeakerMergeTargets(roster.entries, "speaker_0", "system");
  assert.equal(targets[0].isSuggested, true);

  const segments = [
    {
      id: "seg-1",
      text: "First part here. Second part belongs to Marcus.",
      source: "mic",
      speaker: "you",
      recorderName: "Chad",
      timestamp: 10,
      endTimestamp: 20,
    },
  ];
  const [point] = findSentenceSplitPoints(segments[0].text);
  const split = splitTranscriptSegment(
    segments,
    "seg-1",
    point.index,
    {
      speakerId: "speaker_1",
      speakerName: "Marcus",
      source: "system",
      isMapped: false,
      suggestedName: "Marcus",
      suggestedProfileId: 12,
      recorderName: undefined,
    },
    () => "seg-1-part2"
  );

  assert.equal(split[0].recorderName, "Chad");
  assert.equal(split[1].recorderName, undefined);
  assert.equal(split[1].speaker, "speaker_1");
  assert.equal(split[1].speakerName, undefined);
  assert.equal(split[1].suggestedName, "Marcus");
  assert.equal(split[1].suggestedProfileId, 12);
  assert.equal(split[1].speakerStatus, "suggested");
});

test("M12b, M12c & M12f: mergeQueuedSpeakerRename rekeys absorbed entries, mention detection requires exact token match, and Arabic question marks split sentences", async () => {
  const {
    findSentenceSplitPoints,
    mergeQueuedSpeakerRename,
    queueSpeakerRename,
    replaceSpeakerNameInSummary,
    summaryMentionsSpeaker,
  } = await loadRosterUtils();

  // M12b: merge speaker_0 (Speaker 1 -> Alice) into speaker_1 (Speaker 2 -> Bob), then rename Bob -> Robert.
  let queue = queueSpeakerRename([], "Speaker 1", "Alice", null, "speaker_0");
  queue = queueSpeakerRename(queue, "Speaker 2", "Bob", null, "speaker_1");
  queue = mergeQueuedSpeakerRename(queue, "speaker_0", "speaker_1", "Alice", "Bob", "bob@acme.com");
  queue = queueSpeakerRename(queue, "Bob", "Robert", "robert@acme.com", "speaker_1");

  const synced = replaceSpeakerNameInSummary("Speaker 1 agreed with Speaker 2.", queue);
  assert.equal(synced.content, "Robert agreed with Robert.");
  assert.equal(synced.replacedCount, 2);

  // M12c: partial match inside [@Sarah Chen](mention:...) must NOT trigger summary banner.
  const mentionSummary = "Action for [@Sarah Chen](mention:sarah@acme.com).";
  assert.equal(summaryMentionsSpeaker(mentionSummary, "Sarah"), false);
  assert.equal(summaryMentionsSpeaker(mentionSummary, "Sarah Chen"), true);

  // M12f: Arabic question mark U+061F splits sentences.
  const arPoints = findSentenceSplitPoints("هل أنت متأكد؟ نعم بالتأكيد.");
  assert.equal(arPoints.length, 1);
  assert.equal(arPoints[0].before, "هل أنت متأكد؟");
  assert.equal(arPoints[0].after, "نعم بالتأكيد.");
});
