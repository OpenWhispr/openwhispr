import type { TranscriptSegment } from "../stores/meetingRecordingStore";
import { buildMentionMarkdown, MENTION_HREF_PREFIX, parseMentionEmail } from "./mentionMarkdown";
import {
  isSelfSideSegment,
  isYouSpeakerName,
  lockTranscriptSpeaker,
  resolveMappedSpeakerName,
  resolveSegmentSpeakerName,
} from "./transcriptSpeakerState";

export interface MeetingSpeakerRosterEntry {
  key: string;
  speakerId: string;
  speakerIds: string[];
  segmentIds: string[];
  displayName: string;
  summaryLabel: string;
  resolvedName?: string;
  isMapped: boolean;
  isSelf: boolean;
  isSuggested: boolean;
  suggestedName?: string;
  suggestedProfileId?: number;
  turnCount: number;
  representativeQuote: string;
  firstTimestamp?: number;
  formattedFirstTimestamp: string | null;
  source: "mic" | "system";
  recorderName?: string;
  colorIdx: number;
}

export interface SpeakerMergeTarget {
  speakerId: string;
  displayName: string;
  isMapped: boolean;
  isSelf: boolean;
  isSuggested?: boolean;
  suggestedName?: string;
  suggestedProfileId?: number;
  turnCount: number;
  colorIdx: number;
}

export interface MeetingSpeakerRosterResult {
  entries: MeetingSpeakerRosterEntry[];
  hasRemoteOrDiarizedSpeakers: boolean;
  turnCountBySpeakerId: Map<string, number>;
}

export interface SentenceSplitPoint {
  index: number;
  before: string;
  after: string;
}

export interface SpeakerRenameRecord {
  from: string;
  to: string;
  email?: string | null;
  speakerKey?: string;
}

export const SPEAKER_COLORS = [
  "text-blue-400",
  "text-green-400",
  "text-purple-400",
  "text-orange-400",
  "text-pink-400",
  "text-cyan-400",
  "text-yellow-400",
  "text-red-400",
];

export const SPEAKER_BORDER_COLORS = [
  "border-s-blue-400/50",
  "border-s-green-400/50",
  "border-s-purple-400/50",
  "border-s-orange-400/50",
  "border-s-pink-400/50",
  "border-s-cyan-400/50",
  "border-s-yellow-400/50",
  "border-s-red-400/50",
];

export const SPEAKER_DOT_COLORS = [
  "bg-blue-400",
  "bg-green-400",
  "bg-purple-400",
  "bg-orange-400",
  "bg-pink-400",
  "bg-cyan-400",
  "bg-yellow-400",
  "bg-red-400",
];

export const isLikelyEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

export const nameFromEmail = (email: string) => email.split("@")[0] || email;

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "etc",
  "fig",
  "no",
  "inc",
  "ltd",
  "corp",
  "e.g",
  "i.e",
  "u.s",
  "u.k",
]);

export const isSyntheticSpeakerId = (speakerId?: string | null): boolean =>
  Boolean(speakerId && speakerId.startsWith("unassigned_"));

export const getSpeakerNumber = (speakerId: string): number => {
  const match = speakerId.match(/speaker_(\d+)/);
  return match ? Number(match[1]) + 1 : 1;
};

export const getEffectiveSpeakerKey = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string => {
  const name = resolveSegmentSpeakerName(segment, speakerMappings);
  if (name) return `name:${name.toLowerCase()}`;
  if (segment.speaker) return `id:${segment.speaker}`;
  return `src:${segment.source}`;
};

export function formatSpeakerTimestamp(
  timestamp?: number,
  baselineTimestamp?: number
): string | null {
  if (timestamp == null || !Number.isFinite(timestamp)) return null;
  let totalSeconds: number;
  if (timestamp > 1e11) {
    if (
      baselineTimestamp == null ||
      !Number.isFinite(baselineTimestamp) ||
      baselineTimestamp <= 1e11
    ) {
      return null;
    }
    totalSeconds = Math.max(0, Math.floor((timestamp - baselineTimestamp) / 1000));
  } else {
    totalSeconds = Math.max(0, Math.floor(timestamp));
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function pickRepresentativeQuote(texts: string[]): string {
  let best = "";
  let bestScore = -1;
  for (const raw of texts) {
    const cleaned = raw.trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const words = cleaned.split(/\s+/).length;
    // Prefer substantive utterances over short backchannels like "Yeah."
    const substantiveBonus = words >= 4 && cleaned.length >= 20 ? 10_000 : 0;
    const score = substantiveBonus + cleaned.length;
    if (score > bestScore) {
      bestScore = score;
      best = cleaned;
    }
  }
  return best;
}

export function extractMeetingSpeakerRoster({
  segments,
  speakerMappings,
  youLabel,
  recorderLabel,
  formatSpeakerNumber,
  colorByKey,
  paletteSize = 8,
}: {
  segments: TranscriptSegment[];
  speakerMappings?: Record<string, string>;
  youLabel: string;
  recorderLabel: string;
  formatSpeakerNumber: (n: number) => string;
  colorByKey?: Map<string, number>;
  paletteSize?: number;
}): MeetingSpeakerRosterResult {
  const turnCountBySpeakerId = new Map<string, number>();
  let hasRemoteOrDiarizedSpeakers = false;

  let baselineTimestamp: number | undefined;
  for (const segment of segments) {
    if (segment.speaker) {
      turnCountBySpeakerId.set(
        segment.speaker,
        (turnCountBySpeakerId.get(segment.speaker) ?? 0) + 1
      );
    }
    if (segment.source === "system" || (segment.speaker && segment.speaker !== "you")) {
      hasRemoteOrDiarizedSpeakers = true;
    }
    const candidateBase = segment.recordingStartTimestamp ?? segment.timestamp;
    if (
      candidateBase != null &&
      Number.isFinite(candidateBase) &&
      (baselineTimestamp === undefined || candidateBase < baselineTimestamp)
    ) {
      baselineTimestamp = candidateBase;
    }
  }

  if (!hasRemoteOrDiarizedSpeakers) {
    return { entries: [], hasRemoteOrDiarizedSpeakers: false, turnCountBySpeakerId };
  }

  interface Bucket {
    key: string;
    speakerId: string;
    speakerIds: Set<string>;
    segmentIds: string[];
    displayName: string;
    summaryLabel: string;
    resolvedName?: string;
    isMapped: boolean;
    isSelf: boolean;
    isSuggested: boolean;
    suggestedName?: string;
    suggestedProfileId?: number;
    turnCount: number;
    texts: string[];
    firstTimestamp?: number;
    source: "mic" | "system";
    recorderName?: string;
    colorIdx: number;
  }

  const buckets = new Map<string, Bucket>();
  const localColorMap = new Map<string, number>();
  let nextColorIdx = 0;

  for (const segment of segments) {
    const activeName = resolveSegmentSpeakerName(segment, speakerMappings);
    const isNameFromMapping = !!resolveMappedSpeakerName(segment, speakerMappings);
    const selfSide = isSelfSideSegment(segment, speakerMappings, youLabel);
    const rowKey = `${getEffectiveSpeakerKey(segment, speakerMappings)}:${segment.recorderName ?? ""}`;

    let colorIdx = 0;
    if (!selfSide && !(segment.source === "mic" && !segment.speaker)) {
      if (colorByKey?.has(rowKey)) {
        colorIdx = colorByKey.get(rowKey)!;
      } else {
        if (!localColorMap.has(rowKey)) {
          localColorMap.set(rowKey, nextColorIdx % paletteSize);
          nextColorIdx += 1;
        }
        colorIdx = localColorMap.get(rowKey)!;
      }
    }

    const speakerId = segment.speaker || (selfSide ? "you" : `unassigned_${segment.source}`);
    const isOriginallyYou = speakerId === "you";
    const shownName =
      activeName && !isNameFromMapping && isYouSpeakerName(activeName, youLabel)
        ? segment.recorderName || recorderLabel
        : activeName;
    const summaryLabel =
      shownName ||
      segment.speakerName ||
      (isOriginallyYou || selfSide
        ? segment.recorderName || recorderLabel
        : formatSpeakerNumber(getSpeakerNumber(speakerId || "speaker_0")));
    const hasSuggestion = !!segment.suggestedName && !activeName;
    const displayName = hasSuggestion
      ? isYouSpeakerName(segment.suggestedName!, youLabel)
        ? segment.recorderName || recorderLabel
        : segment.suggestedName!
      : summaryLabel;

    const existing = buckets.get(rowKey);
    if (existing) {
      existing.turnCount += 1;
      existing.segmentIds.push(segment.id);
      existing.texts.push(segment.text);
      if (segment.speaker) existing.speakerIds.add(segment.speaker);
      if (
        segment.timestamp != null &&
        Number.isFinite(segment.timestamp) &&
        (existing.firstTimestamp === undefined || segment.timestamp < existing.firstTimestamp)
      ) {
        existing.firstTimestamp = segment.timestamp;
      }
      if (!existing.suggestedName && hasSuggestion) {
        existing.isSuggested = true;
        existing.suggestedName = segment.suggestedName;
        existing.suggestedProfileId = segment.suggestedProfileId;
        if (!existing.isMapped) {
          existing.displayName = displayName;
        }
      }
      if (segment.source === "system") {
        existing.source = "system";
      }
    } else {
      const speakerIds = new Set<string>();
      if (segment.speaker) speakerIds.add(segment.speaker);
      buckets.set(rowKey, {
        key: rowKey,
        speakerId,
        speakerIds,
        segmentIds: [segment.id],
        displayName,
        summaryLabel,
        resolvedName: activeName,
        isMapped: Boolean(activeName || segment.speakerName || isOriginallyYou || selfSide),
        isSelf: selfSide,
        isSuggested: hasSuggestion,
        suggestedName: hasSuggestion ? segment.suggestedName : undefined,
        suggestedProfileId: hasSuggestion ? segment.suggestedProfileId : undefined,
        turnCount: 1,
        texts: [segment.text],
        firstTimestamp: segment.timestamp,
        source: segment.source,
        recorderName: segment.recorderName,
        colorIdx,
      });
    }
  }

  const allEntries: MeetingSpeakerRosterEntry[] = Array.from(buckets.values()).map((bucket) => ({
    key: bucket.key,
    speakerId: bucket.speakerId,
    speakerIds: Array.from(bucket.speakerIds),
    segmentIds: bucket.segmentIds,
    displayName: bucket.displayName,
    summaryLabel: bucket.summaryLabel,
    resolvedName: bucket.resolvedName,
    isMapped: bucket.isMapped,
    isSelf: bucket.isSelf,
    isSuggested: bucket.isSuggested,
    suggestedName: bucket.suggestedName,
    suggestedProfileId: bucket.suggestedProfileId,
    turnCount: bucket.turnCount,
    representativeQuote: pickRepresentativeQuote(bucket.texts),
    firstTimestamp: bucket.firstTimestamp,
    formattedFirstTimestamp: formatSpeakerTimestamp(bucket.firstTimestamp, baselineTimestamp),
    source: bucket.source,
    recorderName: bucket.recorderName,
    colorIdx: bucket.colorIdx,
  }));

  // Keep self entry first, preserve appearance order for the rest so chips don't jump on rename.
  const selfEntries = allEntries.filter((e) => e.isSelf);
  const otherEntries = allEntries.filter((e) => !e.isSelf);

  return {
    entries: [...selfEntries, ...otherEntries],
    hasRemoteOrDiarizedSpeakers: true,
    turnCountBySpeakerId,
  };
}

export function getSpeakerMergeTargets(
  entries: MeetingSpeakerRosterEntry[],
  sourceSpeakerId: string,
  sourceChannel: "mic" | "system",
  options?: { sourceKey?: string; isSelfSpeaker?: boolean }
): SpeakerMergeTarget[] {
  if (options?.isSelfSpeaker || sourceSpeakerId === "you") return [];
  return entries
    .filter(
      (other) =>
        !isSyntheticSpeakerId(other.speakerId) &&
        (options?.sourceKey ? other.key !== options.sourceKey : true) &&
        other.speakerId !== sourceSpeakerId &&
        !(sourceChannel === "system" && other.isSelf)
    )
    .map((other) => ({
      speakerId: other.speakerId,
      displayName: other.displayName,
      isMapped: other.isMapped,
      isSelf: other.isSelf,
      isSuggested: other.isSuggested,
      suggestedName: other.suggestedName,
      suggestedProfileId: other.suggestedProfileId,
      turnCount: other.turnCount,
      colorIdx: other.colorIdx,
    }));
}

export function getAssignableUnnamedSpeakers(
  entries: MeetingSpeakerRosterEntry[],
  selectedSegments: TranscriptSegment[]
): SpeakerMergeTarget[] {
  return entries
    .filter((entry) => {
      if (entry.isMapped || entry.isSelf || isSyntheticSpeakerId(entry.speakerId)) {
        return false;
      }
      if (selectedSegments.length > 0) {
        const entryIds = new Set(
          entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
        );
        if (selectedSegments.every((seg) => Boolean(seg.speaker && entryIds.has(seg.speaker)))) {
          return false;
        }
      }
      return true;
    })
    .map((entry) => ({
      speakerId: entry.speakerId,
      displayName: entry.displayName,
      isMapped: entry.isMapped,
      isSelf: entry.isSelf,
      isSuggested: entry.isSuggested,
      suggestedName: entry.suggestedName,
      suggestedProfileId: entry.suggestedProfileId,
      turnCount: entry.turnCount,
      colorIdx: entry.colorIdx,
    }));
}

export function applySpeakerTargetToSegment(
  segment: TranscriptSegment,
  target: {
    speakerId: string;
    displayName?: string;
    isMapped: boolean;
    isSuggested?: boolean;
    suggestedName?: string;
    suggestedProfileId?: number;
  }
): TranscriptSegment {
  if (target.isMapped && target.displayName) {
    return lockTranscriptSpeaker(segment, {
      speaker: target.speakerId,
      speakerName: target.displayName,
      speakerIsPlaceholder: false,
      suggestedName: undefined,
      suggestedProfileId: undefined,
    });
  }
  const preserveSuggestion =
    !target.isMapped && Boolean(target.isSuggested && target.suggestedName);
  return {
    ...segment,
    speaker: target.speakerId,
    speakerName: undefined,
    speakerNameFromUser: false,
    speakerIsPlaceholder: false,
    suggestedName: preserveSuggestion ? target.suggestedName : undefined,
    suggestedProfileId: preserveSuggestion ? target.suggestedProfileId : undefined,
    speakerLocked: false,
    speakerLockSource: undefined,
    speakerStatus: preserveSuggestion ? "suggested" : "confirmed",
  };
}

export function assignSegmentsToSpeakerTarget(
  segments: TranscriptSegment[],
  targetSegmentIds: Set<string>,
  target: {
    speakerId: string;
    displayName?: string;
    isMapped: boolean;
    isSuggested?: boolean;
    suggestedName?: string;
    suggestedProfileId?: number;
  }
): TranscriptSegment[] {
  if (!targetSegmentIds.size || !target.speakerId) {
    return segments;
  }
  return segments.map((segment) =>
    targetSegmentIds.has(segment.id) ? applySpeakerTargetToSegment(segment, target) : segment
  );
}

export function mergeSpeakerSegments(
  segments: TranscriptSegment[],
  sourceSpeakerId: string,
  target: {
    speakerId: string;
    displayName?: string;
    isMapped: boolean;
    isSuggested?: boolean;
    suggestedName?: string;
    suggestedProfileId?: number;
  }
): TranscriptSegment[] {
  if (!sourceSpeakerId || !target.speakerId || sourceSpeakerId === target.speakerId) {
    return segments;
  }
  return segments.map((segment) =>
    segment.speaker === sourceSpeakerId ? applySpeakerTargetToSegment(segment, target) : segment
  );
}

export function findSentenceSplitPoints(text: string): SentenceSplitPoint[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const points: SentenceSplitPoint[] = [];
  const boundaryRe = /([.!?؟…]+["'”’)\]]*)(?=\s+\S)|([。！？…]+["'”’）」』】]*)(?=\s*\S)/gu;

  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(trimmed)) !== null) {
    const tokenWithQuotes = match[1] || match[2];
    const endIdx = match.index + tokenWithQuotes.length;

    if (tokenWithQuotes.startsWith(".")) {
      const prefix = trimmed.slice(0, match.index);
      // Skip abbreviations and single-letter initials like "Dr." or "J."
      const wordMatch = prefix.match(/([A-Za-z]+(?:\.[A-Za-z]+)*)$/);
      if (wordMatch) {
        const token = wordMatch[1].toLowerCase();
        if (ABBREVIATIONS.has(token) || token.length === 1) {
          continue;
        }
      }
    }

    const before = trimmed.slice(0, endIdx).trim();
    const after = trimmed.slice(endIdx).trim();
    if (before.length > 0 && after.length > 0) {
      points.push({ index: endIdx, before, after });
    }
  }

  return points;
}

export function splitTranscriptSegment(
  segments: TranscriptSegment[],
  segmentId: string,
  splitIndex: number,
  secondSpeaker: {
    speakerId?: string;
    speakerName: string;
    source?: "mic" | "system";
    isMapped?: boolean;
    suggestedName?: string;
    suggestedProfileId?: number;
    recorderName?: string;
  },
  idGenerator: () => string = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${segmentId}-split-${Date.now()}`
): TranscriptSegment[] {
  const targetIdx = segments.findIndex((s) => s.id === segmentId);
  if (targetIdx < 0) return segments;

  const original = segments[targetIdx];
  const trimmed = original.text.trim();
  if (splitIndex <= 0 || splitIndex >= trimmed.length) return segments;

  const before = trimmed.slice(0, splitIndex).trim();
  const after = trimmed.slice(splitIndex).trim();
  if (!before || !after) return segments;

  let splitTimestamp = original.timestamp;
  let firstEndTimestamp = original.endTimestamp;
  if (
    original.timestamp != null &&
    original.endTimestamp != null &&
    original.endTimestamp > original.timestamp
  ) {
    const ratio = before.length / (before.length + after.length);
    const interpolated = original.timestamp + (original.endTimestamp - original.timestamp) * ratio;
    firstEndTimestamp = interpolated;
    splitTimestamp = interpolated;
  }

  const firstSegment: TranscriptSegment = {
    ...original,
    text: before,
    endTimestamp: firstEndTimestamp,
  };

  const secondId = idGenerator();
  const secondSpeakerId =
    secondSpeaker.speakerId ??
    (secondSpeaker.speakerName !== original.speakerName ? `split_${secondId}` : original.speaker);

  const secondBase: TranscriptSegment = {
    ...original,
    id: secondId,
    text: after,
    source: secondSpeaker.source ?? original.source,
    recorderName: secondSpeaker.recorderName,
    timestamp: splitTimestamp,
    endTimestamp: original.endTimestamp,
    speaker: secondSpeakerId,
  };

  // Splitting into an unnamed cluster (e.g. "Speaker 3") must NOT lock the placeholder
  // string as a permanent speakerName; leave speakerName unset so renaming that cluster updates it.
  const hasSuggestion = Boolean(secondSpeaker.suggestedName);
  const secondSegment: TranscriptSegment =
    secondSpeaker.isMapped === false && secondSpeaker.speakerId
      ? {
          ...secondBase,
          speaker: secondSpeakerId,
          speakerName: undefined,
          speakerNameFromUser: false,
          speakerIsPlaceholder: false,
          suggestedName: secondSpeaker.suggestedName,
          suggestedProfileId: hasSuggestion ? secondSpeaker.suggestedProfileId : undefined,
          speakerLocked: false,
          speakerLockSource: undefined,
          speakerStatus: hasSuggestion ? "suggested" : "confirmed",
        }
      : lockTranscriptSpeaker(secondBase, {
          speaker: secondSpeakerId,
          speakerName: secondSpeaker.speakerName,
          speakerIsPlaceholder: false,
          suggestedName: undefined,
          suggestedProfileId: undefined,
        });

  return [
    ...segments.slice(0, targetIdx),
    firstSegment,
    secondSegment,
    ...segments.slice(targetIdx + 1),
  ];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Generic numbered placeholders ("Speaker 1" and all localized equivalents) match
// case-insensitively across prose, while proper names ("Will", "May") stay case-sensitive
// so common lowercase words are untouched.
const LOCALIZED_SPEAKER_PLACEHOLDER_RE =
  /^(?:speaker|sprecher|intervenant|participante|partecipante|участник|спикер|发言者|發言者|話者|المتحدث)\s+\d+$/iu;

const isCaseInsensitiveSpeakerLabel = (label: string) =>
  LOCALIZED_SPEAKER_PLACEHOLDER_RE.test(label.trim());

function toCaseInsensitiveRegExpPattern(label: string): string {
  let out = "";
  for (const ch of label) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    out += lower !== upper ? `[${escapeRegExp(lower)}${escapeRegExp(upper)}]` : escapeRegExp(ch);
  }
  return out;
}

const CJK_SCRIPT_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const CJK_CHAR_RE = new RegExp(`[${CJK_SCRIPT_CLASS}]`, "u");
const DIGIT_CHAR_RE = /\p{N}/u;
// Reject adjacent digits, underscores, and non-CJK letters while allowing CJK characters
// (which have no spaces around words or particles).
const NON_CJK_PREFIX = `(?<![\\p{N}_])(?<!(?![${CJK_SCRIPT_CLASS}])\\p{L})`;
const NON_CJK_SUFFIX = `(?![\\p{N}_]|(?![${CJK_SCRIPT_CLASS}])\\p{L})`;
const MENTION_TOKEN_RE = /^\[@([^\]]+)\]\((mention:[^)\s]+)\)$/;

function buildBoundaryWrappedPattern(label: string, bodyPattern: string): string {
  if (!CJK_CHAR_RE.test(label)) {
    return `${NON_CJK_PREFIX}${bodyPattern}${NON_CJK_SUFFIX}`;
  }
  const chars = Array.from(label);
  const firstChar = chars[0] ?? "";
  const lastChar = chars[chars.length - 1] ?? "";
  const prefix = CJK_CHAR_RE.test(firstChar)
    ? ""
    : DIGIT_CHAR_RE.test(firstChar)
      ? "(?<![\\p{N}])"
      : NON_CJK_PREFIX;
  const suffix = DIGIT_CHAR_RE.test(lastChar)
    ? "(?![\\p{N}])"
    : CJK_CHAR_RE.test(lastChar)
      ? ""
      : NON_CJK_SUFFIX;
  return `${prefix}${bodyPattern}${suffix}`;
}

function buildWordBoundaryPattern(label: string): RegExp {
  const flags = isCaseInsensitiveSpeakerLabel(label) ? "giu" : "gu";
  return new RegExp(buildBoundaryWrappedPattern(label, escapeRegExp(label)), flags);
}

function isProtectedSummaryToken(part: string): boolean {
  return (
    (part.startsWith("<") && part.endsWith(">")) ||
    (part.startsWith("](") && part.endsWith(")")) ||
    MENTION_TOKEN_RE.test(part)
  );
}

// Keep HTML tags and Markdown link targets untouched when scanning or replacing prose.
function splitSummaryProseSegments(content: string): string[] {
  return content.split(/(<[^>]+>|\[@[^\]]+\]\(mention:[^)\s]+\)|\]\([^)\s]+\))/g);
}

const GENERIC_PROSE_PRONOUNS = new Set([
  "you",
  "me",
  "i",
  "we",
  "us",
  "self",
  "du",
  "vous",
  "tú",
  "tu",
  "você",
  "вы",
  "あなた",
  "你",
  "أنت",
]);

const isGenericProsePronoun = (label: string) =>
  GENERIC_PROSE_PRONOUNS.has(label.trim().toLowerCase());

export function summaryMentionsSpeaker(summary: string, oldLabel: string): boolean {
  const trimmed = oldLabel.trim();
  if (!summary || !trimmed) return false;
  if (isGenericProsePronoun(trimmed)) {
    // Only match generic pronouns ("You") inside explicit mention chips or structured speaker prefixes,
    // never free-form prose like "Thank You all".
    const mentionRe = new RegExp(`\\[@\\s*${escapeRegExp(trimmed)}\\s*\\]\\(mention:`, "iu");
    const speakerPrefixRe = new RegExp(
      `(?:^|\\n)(?:[-*]\\s+)?(?:\\*\\*)?${escapeRegExp(trimmed)}(?:\\*\\*)?[:：]`,
      "u"
    );
    return mentionRe.test(summary) || speakerPrefixRe.test(summary);
  }
  const trimmedLower = trimmed.toLowerCase();
  const regex = buildWordBoundaryPattern(trimmed);
  for (const part of splitSummaryProseSegments(summary)) {
    const match = part.match(MENTION_TOKEN_RE);
    if (match) {
      if (
        match[2].startsWith(MENTION_HREF_PREFIX) &&
        match[1].trim().toLowerCase() === trimmedLower
      ) {
        return true;
      }
      continue;
    }
    if (isProtectedSummaryToken(part)) {
      continue;
    }
    regex.lastIndex = 0;
    if (regex.test(part)) return true;
  }
  return false;
}

export function replaceSpeakerNameInSummary(
  summary: string,
  replacements: SpeakerRenameRecord[]
): { content: string; replacedCount: number } {
  if (!summary || replacements.length === 0) {
    return { content: summary, replacedCount: 0 };
  }

  const active = replacements
    .map((r) => ({ from: r.from.trim(), to: r.to.trim(), email: r.email ?? null }))
    .filter((r) => r.from && r.to && r.from.toLowerCase() !== r.to.toLowerCase());

  if (active.length === 0) {
    return { content: summary, replacedCount: 0 };
  }

  // Deduplicate by lowercase `from`, keeping latest `to`, then sort longest-first
  // so e.g. "Speaker 10" is matched before "Speaker 1".
  const byFrom = new Map<string, SpeakerRenameRecord>();
  for (const r of active) {
    byFrom.set(r.from.toLowerCase(), r);
  }
  const ordered = Array.from(byFrom.values()).sort((a, b) => b.from.length - a.from.length);

  // Stash replacements behind unique sentinels so later passes (e.g. prose rename
  // after a mention or pronoun-prefix rename) never double-replace newly written names.
  let sentinelStart = "\uE000";
  while (
    summary.includes(sentinelStart) ||
    ordered.some((r) => r.from.includes(sentinelStart) || r.to.includes(sentinelStart))
  ) {
    sentinelStart += "\uE000";
  }
  const sentinelEnd = "\uE001";
  const sentinelRe = new RegExp(
    `(${escapeRegExp(sentinelStart)}\\d+${escapeRegExp(sentinelEnd)})`,
    "g"
  );
  const placeholderMap = new Map<string, string>();
  const stash = (value: string) => {
    const token = `${sentinelStart}${placeholderMap.size}${sentinelEnd}`;
    placeholderMap.set(token, value);
    return token;
  };
  const restorePlaceholders = (text: string) =>
    placeholderMap.size === 0
      ? text
      : text.replace(sentinelRe, (token) => placeholderMap.get(token) ?? token);

  let replacedCount = 0;
  const withUpdatedMentions = summary.replace(
    /\[@([^\]]+)\]\((mention:[^)\s]+)\)/g,
    (full, label: string, href: string) => {
      const match = byFrom.get(label.trim().toLowerCase());
      if (!match || !href.startsWith(MENTION_HREF_PREFIX)) return full;
      replacedCount += 1;
      const oldEmail = parseMentionEmail(href);
      // Never preserve the previous person's email on a renamed mention unless the caller
      // explicitly supplied the new speaker's email (or it matches the existing email).
      if (match.email) {
        return stash(buildMentionMarkdown({ name: match.to, email: match.email }));
      }
      if (!oldEmail) {
        return stash(buildMentionMarkdown({ name: match.to, email: null }));
      }
      return stash(match.to);
    }
  );

  // Generic pronouns ("You") are only replaced at structured speaker prefixes (e.g. "**You:**"),
  // never inside arbitrary prose ("Thank You all").
  const pronounReplacements: SpeakerRenameRecord[] = [];
  const proseReplacements: SpeakerRenameRecord[] = [];
  for (const record of ordered) {
    if (isGenericProsePronoun(record.from)) {
      pronounReplacements.push(record);
    } else {
      proseReplacements.push(record);
    }
  }

  let afterPronounPrefixes = withUpdatedMentions;
  if (pronounReplacements.length > 0) {
    const pronounMap = new Map<string, string>();
    const pronounPatterns: string[] = [];
    for (const record of pronounReplacements) {
      pronounMap.set(record.from, record.to);
      pronounPatterns.push(escapeRegExp(record.from));
    }
    const pronounPrefixRe = new RegExp(
      `((?:^|\\n)(?:[-*]\\s+)?(?:\\*\\*)?)(${pronounPatterns.join("|")})((?:\\*\\*)?[:：])`,
      "gu"
    );
    afterPronounPrefixes = afterPronounPrefixes.replace(
      pronounPrefixRe,
      (_full, pre: string, matched: string, post: string) => {
        const replacement = pronounMap.get(matched);
        if (replacement == null) return _full;
        replacedCount += 1;
        return `${pre}${stash(replacement)}${post}`;
      }
    );
  }

  if (proseReplacements.length === 0) {
    return { content: restorePlaceholders(afterPronounPrefixes), replacedCount };
  }

  const exactMap = new Map<string, string>();
  const caseInsensitiveMap = new Map<string, string>();
  const patternParts: string[] = [];
  for (const { from, to } of proseReplacements) {
    if (isCaseInsensitiveSpeakerLabel(from)) {
      caseInsensitiveMap.set(from.toLowerCase(), to);
      patternParts.push(buildBoundaryWrappedPattern(from, toCaseInsensitiveRegExpPattern(from)));
    } else {
      exactMap.set(from, to);
      patternParts.push(buildBoundaryWrappedPattern(from, escapeRegExp(from)));
    }
  }
  // Compile with "gu" (no global "i" flag) so a longer proper name ("Will May") never
  // greedily consumes a lowercase prefix ("will May") and skips a shorter exact match ("May").
  const combinedRegex = new RegExp(`(?:${patternParts.join("|")})`, "gu");

  const parts = splitSummaryProseSegments(afterPronounPrefixes).map((part) => {
    if (isProtectedSummaryToken(part)) return part;
    const subParts = placeholderMap.size > 0 ? part.split(sentinelRe) : [part];
    return subParts
      .map((subPart) => {
        if (placeholderMap.has(subPart)) return subPart;
        return subPart.replace(combinedRegex, (matched) => {
          const replacement =
            exactMap.get(matched) ?? caseInsensitiveMap.get(matched.toLowerCase());
          if (replacement == null) return matched;
          replacedCount += 1;
          return replacement;
        });
      })
      .join("");
  });

  return { content: restorePlaceholders(parts.join("")), replacedCount };
}

export function queueSpeakerRename(
  existing: SpeakerRenameRecord[],
  from: string,
  to: string,
  email?: string | null,
  speakerKey?: string
): SpeakerRenameRecord[] {
  const cleanFrom = from.trim();
  const cleanTo = to.trim();
  if (!cleanFrom || !cleanTo || cleanFrom.toLowerCase() === cleanTo.toLowerCase()) {
    return existing;
  }
  const normalizedEmail = email?.trim() ? email.trim() : null;
  const emailField = normalizedEmail ? { email: normalizedEmail } : {};
  const keyField = speakerKey ? { speakerKey } : {};

  let chained = false;
  const updated: SpeakerRenameRecord[] = [];
  for (const entry of existing) {
    const sameSpeaker = !speakerKey || !entry.speakerKey || entry.speakerKey === speakerKey;
    if (sameSpeaker && entry.to.toLowerCase() === cleanFrom.toLowerCase()) {
      chained = true;
      if (entry.from.toLowerCase() !== cleanTo.toLowerCase()) {
        updated.push({
          from: entry.from,
          to: cleanTo,
          ...emailField,
          ...(entry.speakerKey ? { speakerKey: entry.speakerKey } : keyField),
        });
      }
    } else if (entry.from.toLowerCase() === cleanFrom.toLowerCase()) {
      chained = true;
      updated.push({ from: entry.from, to: cleanTo, ...emailField, ...keyField });
    } else {
      updated.push(entry);
    }
  }

  if (!chained) {
    updated.push({ from: cleanFrom, to: cleanTo, ...emailField, ...keyField });
  }
  return updated;
}

export function mergeQueuedSpeakerRename(
  existing: SpeakerRenameRecord[],
  sourceSpeakerKeys: string | string[],
  targetSpeakerKey: string,
  from?: string,
  to?: string,
  email?: string | null
): SpeakerRenameRecord[] {
  const sourceKeys = new Set(
    (Array.isArray(sourceSpeakerKeys) ? sourceSpeakerKeys : [sourceSpeakerKeys]).filter(Boolean)
  );
  const nextLabel = to?.trim() ?? "";
  if (!nextLabel) {
    let dropped = false;
    const filtered = existing.filter((entry) => {
      if (
        entry.speakerKey &&
        sourceKeys.has(entry.speakerKey) &&
        entry.speakerKey !== targetSpeakerKey
      ) {
        dropped = true;
        return false;
      }
      return true;
    });
    return dropped ? filtered : existing;
  }
  let changed = false;
  const rekeyed = existing.map((entry) => {
    if (
      entry.speakerKey &&
      sourceKeys.has(entry.speakerKey) &&
      entry.speakerKey !== targetSpeakerKey
    ) {
      changed = true;
      return { ...entry, speakerKey: targetSpeakerKey };
    }
    return entry;
  });
  const base = changed ? rekeyed : existing;
  if (!from?.trim()) {
    return base;
  }
  return queueSpeakerRename(base, from, nextLabel, email, targetSpeakerKey);
}
