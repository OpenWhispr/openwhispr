import type { TranscriptSegment } from "../stores/meetingRecordingStore";

export type TranscriptSpeakerStatus = "provisional" | "confirmed" | "suggested" | "locked";
export type TranscriptSpeakerLockSource = "user" | "diarization" | "suggestion";

const SPEAKER_STATE_FIELDS = [
  "speaker",
  "speakerName",
  "speakerIsPlaceholder",
  "suggestedName",
  "suggestedProfileId",
  "speakerStatus",
  "speakerLocked",
  "speakerLockSource",
] as const;

type SpeakerStateField = (typeof SPEAKER_STATE_FIELDS)[number];

const normalizeText = (text: string) => text.trim().replace(/\s+/g, " ");

const getSegmentMatchKey = (segment: TranscriptSegment) =>
  [segment.source, segment.timestamp ?? "", normalizeText(segment.text)].join("|");

const canonicalizeTranscriptSpeakerStatus = (
  status?: string,
  speakerLocked?: boolean,
  speakerLockSource?: TranscriptSpeakerLockSource
): TranscriptSpeakerStatus | undefined => {
  if (speakerLocked || speakerLockSource === "user") {
    return "locked";
  }

  switch (status) {
    case "provisional":
    case "confirmed":
    case "suggested":
    case "locked":
      return status;
    case "suggested_profile":
      return "suggested";
    case "user_locked":
      return "locked";
    case "uncertain_overlap":
      return "provisional";
    default:
      return undefined;
  }
};

const pickSpeakerStatus = (segment: TranscriptSegment): TranscriptSpeakerStatus | undefined => {
  const normalizedStatus = canonicalizeTranscriptSpeakerStatus(
    segment.speakerStatus,
    segment.speakerLocked,
    segment.speakerLockSource
  );
  if (normalizedStatus) return normalizedStatus;
  if (segment.suggestedName && !segment.speakerName) return "suggested";
  if (segment.source === "system" && segment.speakerIsPlaceholder) return "provisional";
  if (segment.speaker && segment.speaker !== "you") return "confirmed";
  return undefined;
};

export const isTranscriptSpeakerLocked = (segment: TranscriptSegment) =>
  !!segment.speakerLocked ||
  segment.speakerLockSource === "user" ||
  canonicalizeTranscriptSpeakerStatus(segment.speakerStatus) === "locked";

export const normalizeTranscriptSegment = (segment: TranscriptSegment): TranscriptSegment => {
  const speakerStatus = pickSpeakerStatus(segment);
  const speakerLocked =
    !!segment.speakerLocked || segment.speakerLockSource === "user" || speakerStatus === "locked";
  return {
    ...segment,
    speakerStatus,
    speakerLocked,
    speakerLockSource: speakerLocked
      ? (segment.speakerLockSource ?? "user")
      : segment.speakerLockSource,
  };
};

export const normalizeTranscriptSegments = (segments: TranscriptSegment[]) =>
  segments.map((segment) => normalizeTranscriptSegment(segment));

export const applyTranscriptSpeakerPatch = (
  segment: TranscriptSegment,
  patch: Partial<Pick<TranscriptSegment, SpeakerStateField>>
) => normalizeTranscriptSegment({ ...segment, ...patch });

export const lockTranscriptSpeaker = (
  segment: TranscriptSegment,
  patch: Partial<Pick<TranscriptSegment, SpeakerStateField>> = {}
) =>
  normalizeTranscriptSegment({
    ...segment,
    ...patch,
    speakerLocked: true,
    speakerStatus: "locked",
    speakerLockSource: "user",
  });

// Naming a speaker locks its lines to the name, except lines only guessed to be
// that speaker (provisional after per-line voice assignment): they take the
// name but stay provisional and unlocked, so they remain marked to check.
export const nameTranscriptSpeaker = (
  segment: TranscriptSegment,
  speakerId: string,
  displayName: string
) =>
  segment.speakerIsPlaceholder &&
  segment.speakerStatus === "provisional" &&
  !isTranscriptSpeakerLocked(segment)
    ? applyTranscriptSpeakerPatch(segment, {
        speakerName: displayName,
        suggestedName: undefined,
        suggestedProfileId: undefined,
      })
    : lockTranscriptSpeaker(segment, {
        speakerName: displayName,
        speaker: speakerId,
        speakerIsPlaceholder: false,
        suggestedName: undefined,
        suggestedProfileId: undefined,
      });

// Live speakers that post-call diarization split into several voices, by live
// speaker id: the voice the speaker's name went to.
export type SplitLiveSpeakers = Record<string, { speaker: string; name: string }>;

const mergeSpeakerFields = (
  existing: TranscriptSegment,
  incoming: TranscriptSegment,
  splitLiveSpeakers?: SplitLiveSpeakers,
  reconciledLiveSpeakerIds?: Record<string, string>
) => {
  const merged = {
    ...incoming,
    id: existing.id,
    ...(existing.recorderName ? { recorderName: existing.recorderName } : {}),
  } as TranscriptSegment;

  // Naming a live speaker locks the name onto the lines it was heard in. When that
  // speaker turns out to be several voices, the lock stays with the voice the
  // name went to, and the others take diarization's result.
  const split = existing.speaker ? splitLiveSpeakers?.[existing.speaker] : undefined;
  if (
    split &&
    incoming.speaker !== split.speaker &&
    existing.speakerName === split.name &&
    isTranscriptSpeakerLocked(existing)
  ) {
    return normalizeTranscriptSegment({
      ...merged,
      speakerLocked: false,
      speakerLockSource: undefined,
    });
  }

  const existingFields = existing as Record<SpeakerStateField, unknown>;
  const mergedFields = merged as Record<SpeakerStateField, unknown>;

  for (const field of SPEAKER_STATE_FIELDS) {
    if (mergedFields[field] === undefined && existingFields[field] !== undefined) {
      mergedFields[field] = existingFields[field];
    }
  }

  if (existing.speakerNameFromUser && existing.speaker) {
    // Offline IDs can be reordered, and the selected self name can differ from
    // its profile name ("You" vs the recorder's name). Follow the matched voice.
    // A speaker that matched no voice keeps its name on its lines, as a lock
    // would; with no voices to match, the name follows the ID, as the note's
    // speaker mapping does.
    let matchedSpeaker: string | undefined = existing.speaker;
    if (splitLiveSpeakers) matchedSpeaker = split?.speaker;
    else if (reconciledLiveSpeakerIds) matchedSpeaker = reconciledLiveSpeakerIds[existing.speaker];
    if (matchedSpeaker === undefined || matchedSpeaker === merged.speaker) {
      merged.speakerName = existing.speakerName;
      merged.speakerNameFromUser = true;
    } else if (incoming.speakerName === undefined) {
      delete merged.speakerName;
    }
  }

  if (isTranscriptSpeakerLocked(existing)) {
    // Keep the user's name/lock but let diarization refine the speaker cluster, so one
    // locked label can't freeze a bucket diarization splits into multiple speakers.
    for (const field of SPEAKER_STATE_FIELDS) {
      if (field === "speaker" || field === "speakerIsPlaceholder") continue;
      if (existingFields[field] !== undefined) {
        mergedFields[field] = existingFields[field];
      }
    }
  }

  return normalizeTranscriptSegment(merged);
};

export const mergeTranscriptSegments = (
  existingSegments: TranscriptSegment[],
  incomingSegments: TranscriptSegment[],
  splitLiveSpeakers?: SplitLiveSpeakers,
  reconciledLiveSpeakerIds?: Record<string, string>
) => {
  if (incomingSegments.length === 0) {
    return normalizeTranscriptSegments(existingSegments);
  }
  const existingById = new Map<string, number>();
  const existingByKey = new Map<string, number[]>();

  existingSegments.forEach((segment, index) => {
    if (segment.id) existingById.set(segment.id, index);
    const key = getSegmentMatchKey(segment);
    const bucket = existingByKey.get(key);
    if (bucket) bucket.push(index);
    else existingByKey.set(key, [index]);
  });

  const usedIndexes = new Set<number>();
  const enrichedByIndex = new Map<number, TranscriptSegment>();
  const unmatchedIncoming: TranscriptSegment[] = [];

  incomingSegments.forEach((segment) => {
    const findUnused = (candidates?: number[]) =>
      candidates?.find((candidateIndex) => !usedIndexes.has(candidateIndex));

    let matchIndex = segment.id ? existingById.get(segment.id) : undefined;
    if (matchIndex !== undefined && usedIndexes.has(matchIndex)) matchIndex = undefined;

    if (matchIndex === undefined) {
      matchIndex = findUnused(existingByKey.get(getSegmentMatchKey(segment)));
    }

    if (matchIndex === undefined) {
      const fallbackIndex = existingSegments.findIndex(
        (candidate, existingIndex) =>
          !usedIndexes.has(existingIndex) &&
          candidate.source === segment.source &&
          candidate.text === segment.text
      );
      if (fallbackIndex >= 0) matchIndex = fallbackIndex;
    }

    if (matchIndex !== undefined) {
      usedIndexes.add(matchIndex);
      enrichedByIndex.set(
        matchIndex,
        mergeSpeakerFields(
          existingSegments[matchIndex],
          segment,
          splitLiveSpeakers,
          reconciledLiveSpeakerIds
        )
      );
    } else {
      // Provider row numbers start again in each recording of a resumed note.
      unmatchedIncoming.push(normalizeTranscriptSegment({ ...segment, id: crypto.randomUUID() }));
    }
  });

  // Stopping drains the mic and system sockets independently. A late final
  // can precede an already saved row. Only compare rows from this session:
  // later recordings in a resumed note can use a different timestamp origin.
  const late = unmatchedIncoming.sort(
    (a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity)
  );
  const merged: TranscriptSegment[] = [];
  let next = 0;
  let remainingMatches = enrichedByIndex.size;
  for (const [index, existing] of existingSegments.entries()) {
    const enriched = enrichedByIndex.get(index);
    if (!enriched) {
      merged.push(normalizeTranscriptSegment(existing));
      continue;
    }
    while (
      next < late.length &&
      (late[next].timestamp ?? Infinity) < (enriched.timestamp ?? -Infinity)
    ) {
      merged.push(late[next++]);
    }
    merged.push(enriched);
    if (--remainingMatches === 0) {
      merged.push(...late.slice(next));
      next = late.length;
    }
  }
  return merged.concat(late.slice(next));
};

export const serializeTranscriptSegments = (segments: TranscriptSegment[]) =>
  JSON.stringify(
    segments.map((segment) => ({
      text: segment.text,
      source: segment.source,
      timestamp: segment.timestamp,
      recordingStartTimestamp: segment.recordingStartTimestamp,
      endTimestamp: segment.endTimestamp,
      speaker: segment.speaker,
      speakerName: segment.speakerName,
      speakerNameFromUser: segment.speakerNameFromUser,
      recorderName: segment.recorderName,
      speakerIsPlaceholder: segment.speakerIsPlaceholder,
      suggestedName: segment.suggestedName,
      suggestedProfileId: segment.suggestedProfileId,
      speakerStatus: segment.speakerStatus,
      speakerLocked: segment.speakerLocked,
      speakerLockSource: segment.speakerLockSource,
    }))
  );

// A speaker mapping renames a whole diarization cluster; a locked segment is the
// user correcting one stretch of it. The correction has to outrank the cluster,
// or reassigning part of a mis-split block appears to do nothing (#1533). This
// mirrors the precedence the exporter already applies in transcriptFormatter.js.
export const resolveMappedSpeakerName = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string | undefined => {
  if (segment.speakerName && (segment.speakerNameFromUser || isTranscriptSpeakerLocked(segment))) {
    return undefined;
  }
  // A legacy self mapping belongs to the original recorder, not a teammate
  // who subsequently recorded into the note. Explicit row corrections win above.
  return segment.speaker && !(segment.speaker === "you" && segment.recorderName)
    ? speakerMappings?.[segment.speaker]
    : undefined;
};

export const resolveSegmentSpeakerName = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string | undefined => resolveMappedSpeakerName(segment, speakerMappings) || segment.speakerName;

// Naming a speaker "You" is how the user marks their own voice. The name is
// stored in the UI language it was saved in, so English "You" counts in every
// language alongside the current one.
export const isYouSpeakerName = (name: string, youLabel: string): boolean => {
  const normalized = name.trim().toLowerCase();
  return normalized === "you" || normalized === youLabel.toLowerCase();
};

// Which side of the transcript a bubble sits on follows the name its chip shows,
// so a stretch the user reassigned moves with its new name. An in-person meeting
// is diarized on the mic without knowing which voice is the note taker, so its
// numbered clusters, the user's own included, sit with the other speakers until
// one is named "You". A remote call stores the mic as "you". An unconfirmed
// "You?" suggestion on the mic sits where confirming it would put it.
export const isSelfSideSegment = (
  segment: TranscriptSegment,
  speakerMappings: Record<string, string> | undefined,
  youLabel: string
): boolean => {
  const name = resolveSegmentSpeakerName(segment, speakerMappings);
  if (name) {
    // Automatic profile matches can name a remote voice “You”. Only a name the user
    // chose moves it to their side, even while live identification can still revise it.
    const autoNamedRemote =
      segment.source === "system" &&
      !isTranscriptSpeakerLocked(segment) &&
      !segment.speakerNameFromUser;
    return !autoNamedRemote && isYouSpeakerName(name, youLabel);
  }
  if (
    segment.source === "mic" &&
    segment.suggestedName &&
    isYouSpeakerName(segment.suggestedName, youLabel)
  ) {
    return true;
  }
  if (segment.speaker === "you") return true;
  if (segment.speaker) return false;
  return segment.source === "mic";
};
