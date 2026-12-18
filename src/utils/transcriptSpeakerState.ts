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
  const normalized: TranscriptSegment = { ...segment };
  const normalizedFields = normalized as Record<SpeakerStateField, unknown>;
  for (const field of SPEAKER_STATE_FIELDS) {
    if (normalizedFields[field] === null) {
      normalizedFields[field] = undefined;
    }
  }
  const speakerStatus = pickSpeakerStatus(normalized);
  const speakerLocked =
    !!normalized.speakerLocked ||
    normalized.speakerLockSource === "user" ||
    speakerStatus === "locked";
  return {
    ...normalized,
    speakerStatus,
    speakerLocked,
    speakerLockSource: speakerLocked
      ? (normalized.speakerLockSource ?? "user")
      : normalized.speakerLockSource,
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
  reconciledLiveSpeakerIds?: Record<string, string>,
  splitUserNameSpeaker?: string | null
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
    incoming.speaker != null &&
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
    // Explicit `null` signals an intentional clear and blocks copying from `existing`;
    // normalizeTranscriptSegment converts it back to `undefined` for clean persisted JSON.
    if (mergedFields[field] === undefined && existingFields[field] !== undefined) {
      mergedFields[field] = existingFields[field];
    }
  }

  if (existing.speakerNameFromUser && mergedFields.speaker !== null) {
    if (splitUserNameSpeaker !== undefined) {
      if (splitUserNameSpeaker !== null && splitUserNameSpeaker === merged.speaker) {
        merged.speakerName = existing.speakerName;
        merged.speakerNameFromUser = true;
      } else if (splitUserNameSpeaker !== merged.speaker && incoming.speakerName === undefined) {
        delete merged.speakerName;
      }
    } else if (existing.speaker) {
      // Offline IDs can be reordered, and the selected self name can differ from
      // its profile name ("You" vs the recorder's name). Follow the matched voice.
      // A speaker that matched no voice keeps its name on its lines, as a lock
      // would; with no voices to match, the name follows the ID, as the note's
      // speaker mapping does.
      let matchedSpeaker: string | undefined = existing.speaker;
      if (splitLiveSpeakers) matchedSpeaker = split?.speaker;
      else if (reconciledLiveSpeakerIds)
        matchedSpeaker = reconciledLiveSpeakerIds[existing.speaker];
      if (matchedSpeaker === undefined || matchedSpeaker === merged.speaker) {
        merged.speakerName = existing.speakerName;
        merged.speakerNameFromUser = true;
      } else if (incoming.speakerName === undefined) {
        delete merged.speakerName;
      }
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

export type IncomingDiarizedSegment = TranscriptSegment & {
  splitGroupId?: string;
  splitParentText?: string;
};

const withoutSplitFields = ({
  splitGroupId: _splitGroupId,
  splitParentText: _splitParentText,
  ...segment
}: IncomingDiarizedSegment): TranscriptSegment => segment;

const dominantSplitPart = (parts: TranscriptSegment[]): TranscriptSegment | undefined => {
  if (parts.length === 0) return undefined;
  const charsBySpeaker = new Map<string, number>();
  for (const part of parts) {
    if (!part.speaker) continue;
    charsBySpeaker.set(part.speaker, (charsBySpeaker.get(part.speaker) ?? 0) + part.text.length);
  }
  let dominantSpeaker: string | undefined;
  let bestChars = -1;
  for (const [speaker, chars] of charsBySpeaker) {
    if (chars > bestChars) {
      bestChars = chars;
      dominantSpeaker = speaker;
    }
  }
  return (
    (dominantSpeaker ? parts.find((part) => part.speaker === dominantSpeaker) : undefined) ??
    parts.reduce((best, part) => (part.text.length > best.text.length ? part : best))
  );
};

const resolveSplitUserNameSpeaker = (
  existing: TranscriptSegment,
  parts: TranscriptSegment[],
  dominant: TranscriptSegment,
  liveSplit: { speaker: string; name: string } | undefined,
  splitLiveSpeakers?: SplitLiveSpeakers,
  reconciledLiveSpeakerIds?: Record<string, string>
): string | null | undefined => {
  if (!existing.speakerNameFromUser) return undefined;

  let target: string | null;
  if (splitLiveSpeakers) {
    target = liveSplit?.speaker ?? null;
  } else if (reconciledLiveSpeakerIds) {
    target = existing.speaker ? (reconciledLiveSpeakerIds[existing.speaker] ?? null) : null;
  } else {
    const mainNamed = parts.find((p) => p.speakerName === existing.speakerName)?.speaker;
    target =
      mainNamed ??
      (existing.speaker && parts.some((p) => p.speaker === existing.speaker)
        ? existing.speaker
        : (dominant.speaker ?? null));
  }
  return target ?? dominantSplitPart(parts.filter((p) => !p.speakerName))?.speaker ?? null;
};

export const mergeTranscriptSegments = (
  existingSegments: TranscriptSegment[],
  incomingSegments: IncomingDiarizedSegment[],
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
  const enrichedByIndex = new Map<number, TranscriptSegment[]>();
  const unmatchedIncoming: TranscriptSegment[] = [];

  const mergeInto = (
    existing: TranscriptSegment,
    incoming: TranscriptSegment,
    splitUserNameSpeaker?: string | null
  ) =>
    mergeSpeakerFields(
      existing,
      incoming,
      splitLiveSpeakers,
      reconciledLiveSpeakerIds,
      splitUserNameSpeaker
    );

  const findUnusedByText = (source: TranscriptSegment["source"], text: string) => {
    const normalized = normalizeText(text);
    const index = existingSegments.findIndex(
      (candidate, existingIndex) =>
        !usedIndexes.has(existingIndex) &&
        candidate.source === source &&
        normalizeText(candidate.text) === normalized
    );
    return index >= 0 ? index : undefined;
  };

  const mergeRow = (segment: TranscriptSegment) => {
    let matchIndex = segment.id ? existingById.get(segment.id) : undefined;
    if (matchIndex !== undefined && usedIndexes.has(matchIndex)) matchIndex = undefined;

    if (matchIndex === undefined) {
      matchIndex = existingByKey
        .get(getSegmentMatchKey(segment))
        ?.find((candidateIndex) => !usedIndexes.has(candidateIndex));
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
      enrichedByIndex.set(matchIndex, [mergeInto(existingSegments[matchIndex], segment)]);
    } else {
      // Provider row numbers start again in each recording of a resumed note.
      unmatchedIncoming.push(normalizeTranscriptSegment({ ...segment, id: crypto.randomUUID() }));
    }
  };

  for (let i = 0; i < incomingSegments.length;) {
    const { splitGroupId, splitParentText, source } = incomingSegments[i];
    let groupEnd = i + 1;
    while (splitGroupId && incomingSegments[groupEnd]?.splitGroupId === splitGroupId) groupEnd += 1;
    const parts = incomingSegments.slice(i, groupEnd).map(withoutSplitFields);
    i = groupEnd;

    // Replace the live line in place when present; otherwise merge each part as a regular row.
    const parentIndex =
      parts.length > 1 && splitParentText ? findUnusedByText(source, splitParentText) : undefined;
    if (parentIndex === undefined) {
      parts.forEach(mergeRow);
      continue;
    }

    usedIndexes.add(parentIndex);
    const existing = existingSegments[parentIndex];
    const liveSplit = existing.speaker ? splitLiveSpeakers?.[existing.speaker] : undefined;
    const lockFollowsVoice = !!liveSplit && existing.speakerName === liveSplit.name;
    const dominant = dominantSplitPart(parts)!;
    if (isTranscriptSpeakerLocked(existing) && !lockFollowsVoice) {
      enrichedByIndex.set(parentIndex, [
        mergeInto(existing, { ...dominant, text: splitParentText, timestamp: parts[0].timestamp }),
      ]);
    } else {
      const splitUserNameSpeaker = resolveSplitUserNameSpeaker(
        existing,
        parts,
        dominant,
        liveSplit,
        splitLiveSpeakers,
        reconciledLiveSpeakerIds
      );
      enrichedByIndex.set(
        parentIndex,
        parts.map((part, partIndex) => {
          const row = mergeInto(existing, part, splitUserNameSpeaker);
          return partIndex === 0 ? row : { ...row, id: crypto.randomUUID() };
        })
      );
    }
  }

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
    const enrichedList = enrichedByIndex.get(index);
    if (!enrichedList) {
      merged.push(normalizeTranscriptSegment(existing));
      continue;
    }
    for (const enriched of enrichedList) {
      const timestamp = enriched.timestamp ?? -Infinity;
      while (next < late.length && (late[next].timestamp ?? Infinity) < timestamp) {
        merged.push(late[next++]);
      }
      merged.push(enriched);
    }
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
