import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, GitFork, Loader2, MicOff, Sparkles, Users, X } from "../icons";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { Popover, PopoverTrigger, PopoverContent } from "../ui/popover";
import { Toggle } from "../ui/toggle";
import { Tooltip } from "../ui/tooltip";
import { cn } from "../lib/utils";
import { MAX_SPEAKER_COUNT } from "../../constants/speakerDetection.json";
import type { TranscriptSegment } from "../../stores/meetingRecordingStore";
import {
  isSelfSideSegment,
  isTranscriptSpeakerLocked,
  isYouSpeakerName,
  resolveMappedSpeakerName,
  resolveSegmentSpeakerName,
  type TranscriptSpeakerStatus,
} from "../../utils/transcriptSpeakerState";
import {
  extractMeetingSpeakerRoster,
  findSentenceSplitPoints,
  getAssignableUnnamedSpeakers,
  getEffectiveSpeakerKey,
  getSpeakerMergeTargets,
  getSpeakerNumber,
  isLikelyEmail,
  SPEAKER_BORDER_COLORS,
  SPEAKER_COLORS,
  type MeetingSpeakerRosterEntry,
  type SpeakerMergeTarget,
} from "../../utils/speakerRoster";
import {
  InlineSplitTurnEditor,
  MeetingSpeakerRosterBar,
  SpeakerPicker,
  type SpeakerProfileLite,
} from "./MeetingSpeakerControls";
import { LineReviewBar } from "./LineReviewBar";
import { useMeetingRecordingInfo } from "../../hooks/useMeetingRecordingInfo";

const BUBBLE_STYLES = {
  mic: {
    align: "justify-start",
    radius: "rounded-es-sm",
    bg: "bg-brand-solid/60 text-on-solid/80",
    cursor: "bg-text-on-solid/60",
  },
  system: {
    align: "justify-end",
    radius: "rounded-ee-sm",
    bg: "bg-surface-primary/70 border border-default/70 text-primary/80",
    cursor: "bg-text-primary/40",
  },
} as const;

// One unlabelled line of transcript; measureElement corrects each row on mount.
const ESTIMATED_ROW_PX = 56;
// Renders a screenful before the scroll element has been measured, instead of
// an empty list for one frame. Replaced by the real rect on mount.
const INITIAL_VIEWPORT_RECT = { width: 400, height: 600 };

const getSpeakerStateLabel = (state: TranscriptSpeakerStatus, t: (key: string) => string) => {
  switch (state) {
    case "locked":
      return t("notes.speaker.state.locked");
    case "provisional":
      return t("notes.speaker.state.provisional");
    case "suggested":
      return t("notes.speaker.state.suggested");
    case "confirmed":
    default:
      return t("notes.speaker.state.confirmed");
  }
};

function PartialBubble({
  text,
  source,
  speakerLabel,
  speakerState,
  t,
}: {
  text: string;
  source: "mic" | "system";
  speakerLabel?: string;
  speakerState?: TranscriptSpeakerStatus;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const s = BUBBLE_STYLES[source];
  return (
    <div
      className={cn("flex", s.align)}
      style={{ animation: "agent-message-in 150ms ease-out both" }}
    >
      <div className="max-w-[80%] flex flex-col">
        {speakerLabel && (
          <div className="mb-0.5 flex items-center gap-1 px-1">
            <span dir="auto" className="text-[11px] font-medium text-secondary/70">
              {speakerLabel}
            </span>
            {speakerState === "provisional" && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-secondary/70">
                <Sparkles size={9} />
                {getSpeakerStateLabel("provisional", t)}
              </span>
            )}
          </div>
        )}
        <div
          className={cn(
            "px-3 py-1.5 rounded-lg",
            s.radius,
            s.bg,
            "text-[13px] leading-relaxed italic"
          )}
        >
          <span dir="auto">{text}</span>
          <span
            className={cn("inline-block w-[2px] h-[13px] align-middle ms-0.5", s.cursor)}
            style={{ animation: "agent-cursor-blink 800ms steps(1) infinite" }}
          />
        </div>
      </div>
    </div>
  );
}

function AddContactButton({
  profile,
  onAttachEmail,
  onOpenChange,
  t,
}: {
  profile: { id: number; display_name: string };
  onAttachEmail: (profileId: number, email: string | null) => void;
  onOpenChange?: (open: boolean) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");

  const canSave = isLikelyEmail(draft);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
    if (!next) setDraft("");
  };

  const submit = () => {
    if (!canSave) return;
    onAttachEmail(profile.id, draft.trim().toLowerCase());
    handleOpenChange(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center mb-0.5 px-1.5 py-0.5 rounded-md text-[11px] outline-none cursor-pointer",
            "border border-dashed border-default/70",
            "text-primary/50 hover:text-primary hover:border-default/90 active:scale-[0.98]",
            "transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-focus"
          )}
        >
          {t("notes.speaker.addContact")}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3">
        <div dir="auto" className="text-xs font-medium text-primary truncate mb-2">
          {profile.display_name}
        </div>
        <input
          dir="ltr"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              handleOpenChange(false);
            }
          }}
          placeholder={t("notes.speaker.emailPlaceholder")}
          className={cn(
            "w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary",
            "placeholder:text-primary/45 outline-none",
            "border border-default/70 hover:border-hover focus-visible:border-brand-solid focus-visible:ring-2 focus-visible:ring-brand-solid/10 transition-colors"
          )}
          autoFocus
          type="email"
        />
        <div className="flex justify-end gap-1 mt-2">
          <button
            type="button"
            onClick={() => handleOpenChange(false)}
            className="px-2 py-1 rounded-md text-[11px] text-primary/50 hover:text-primary hover:bg-text-primary/5 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
          >
            {t("notes.speaker.cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSave}
            className={cn(
              "px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus",
              "bg-brand-solid text-on-solid hover:bg-brand-solid/90 active:scale-[0.98]",
              "disabled:bg-surface-secondary disabled:text-secondary/45 disabled:pointer-events-none"
            )}
          >
            {t("notes.speaker.save")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function SpeakerLabel({
  speakerId,
  segment,
  resolvedName,
  isNameFromMapping,
  speakerProfiles,
  participants,
  colorIdx,
  isOriginallyYou,
  recorderLabel,
  self,
  clusterTurnCount,
  rosterEntry,
  rosterEntries,
  isRecording,
  canSplit,
  onOpenSplit,
  onOpenChange,
  onMap,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onConfirm,
  onDismiss,
  openSignal = 0,
  t,
}: {
  speakerId: string;
  segment: TranscriptSegment;
  resolvedName?: string;
  isNameFromMapping: boolean;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  colorIdx: number;
  isOriginallyYou: boolean;
  recorderLabel: string;
  self?: "offer" | "exclude";
  clusterTurnCount: number;
  rosterEntry?: MeetingSpeakerRosterEntry;
  rosterEntries?: MeetingSpeakerRosterEntry[];
  isRecording?: boolean;
  canSplit?: boolean;
  onOpenSplit?: () => void;
  onOpenChange?: (open: boolean) => void;
  onMap?: (
    speakerId: string,
    name: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    name: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    name: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onConfirm?: (speakerId: string, name: string, profileId: number, recorderName?: string) => void;
  onDismiss?: (speakerId: string) => void;
  openSignal?: number;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openSignal > 0) {
      setOpen(true);
      onOpenChange?.(true);
    }
  }, [openSignal, onOpenChange]);
  const closingForSplitRef = useRef(false);
  const handleOpenChange = (next: boolean) => {
    if (next) closingForSplitRef.current = false;
    setOpen(next);
    onOpenChange?.(next);
  };
  const handlePopoverCloseAutoFocus = (event: Event) => {
    if (!closingForSplitRef.current) return;
    event.preventDefault();
    closingForSplitRef.current = false;
  };
  const speakerState =
    segment.speakerLocked || isTranscriptSpeakerLocked(segment)
      ? "locked"
      : segment.speakerStatus ||
        (segment.suggestedName && !resolvedName
          ? "suggested"
          : segment.speakerName || resolvedName
            ? "confirmed"
            : segment.speakerIsPlaceholder
              ? "provisional"
              : undefined);

  const hasSuggestion = !!segment.suggestedName && !resolvedName;

  const canMerge = Boolean(
    onMergeSpeakers || (onMergeRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1)
  );
  const mergeTargets: SpeakerMergeTarget[] =
    !isRecording && canMerge && rosterEntries
      ? getSpeakerMergeTargets(rosterEntries, speakerId, segment.source, {
          sourceKey: rosterEntry?.key,
          isSelfSpeaker: isOriginallyYou || rosterEntry?.isSelf,
        })
      : [];

  const handleMergeWith = canMerge
    ? (target: SpeakerMergeTarget) => {
        if (onMergeRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1) {
          onMergeRosterEntry(rosterEntry, target);
        } else {
          onMergeSpeakers?.(speakerId, target);
        }
        handleOpenChange(false);
      }
    : undefined;

  const assignableSpeakers: SpeakerMergeTarget[] =
    !isRecording && onAssignSegmentCluster && rosterEntries
      ? getAssignableUnnamedSpeakers(rosterEntries, [segment])
      : [];

  const handleAssignCluster = onAssignSegmentCluster
    ? (target: SpeakerMergeTarget) => {
        onAssignSegmentCluster(segment.id, target);
        handleOpenChange(false);
      }
    : undefined;

  const scopeControl =
    onAssignSegment && clusterTurnCount > 1
      ? {
          turnCount: clusterTurnCount,
          onSelectSingle: (name: string, email?: string | null, profileId?: number) => {
            onAssignSegment(segment.id, name, email, profileId);
            handleOpenChange(false);
          },
          onSelectSingleCluster: !isRecording ? handleAssignCluster : undefined,
        }
      : undefined;

  const hasConfirmedUserAssignedName = Boolean(
    (resolvedName || segment.speakerName) &&
    !segment.speakerIsPlaceholder &&
    !segment.suggestedName &&
    (isNameFromMapping || isTranscriptSpeakerLocked(segment) || segment.speakerNameFromUser)
  );
  const defaultScope: "all" | "single" =
    scopeControl && hasConfirmedUserAssignedName ? "single" : "all";

  const speakerContext = rosterEntry
    ? {
        quote: rosterEntry.representativeQuote,
        turnCount: rosterEntry.turnCount,
        firstTimestamp: rosterEntry.formattedFirstTimestamp,
      }
    : undefined;

  const handleSelectClusterName = (name: string, email?: string | null, profileId?: number) => {
    if (onRenameRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1) {
      onRenameRosterEntry(rosterEntry, name, email, profileId);
      handleOpenChange(false);
      return;
    }
    if (!speakerId && onAssignSegment) {
      onAssignSegment(segment.id, name, email, profileId);
      handleOpenChange(false);
      return;
    }
    if (segment.recorderName) onMap?.(speakerId, name, email, profileId, segment.recorderName);
    else onMap?.(speakerId, name, email, profileId);
    handleOpenChange(false);
  };

  if (hasSuggestion) {
    const suggestedLabel = isYouSpeakerName(segment.suggestedName!, t("notes.speaker.you"))
      ? recorderLabel
      : segment.suggestedName!;
    return (
      <span className="inline-flex items-center gap-0.5 mb-0.5 rounded-md border border-dashed border-amber-solid/45 bg-amber-surface/40 ps-1.5 pe-0.5 py-0.5">
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex items-center text-[11px] font-medium text-primary/85 hover:text-primary transition-colors cursor-pointer outline-none rounded-sm focus-visible:ring-1 focus-visible:ring-focus"
              title={t("notes.speaker.isThisPerson", { name: suggestedLabel })}
            >
              <span dir="auto">{suggestedLabel}</span>
              <span aria-hidden="true" className="text-amber font-semibold">
                ?
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-72 p-0" onCloseAutoFocus={handlePopoverCloseAutoFocus}>
            <SpeakerPicker
              speakerProfiles={speakerProfiles}
              participants={participants}
              assignableSpeakers={assignableSpeakers}
              onSelectCluster={handleAssignCluster}
              speakerContext={speakerContext}
              suggestion={{
                label: suggestedLabel,
                onConfirm: () => {
                  onConfirm?.(
                    speakerId,
                    segment.suggestedName!,
                    segment.suggestedProfileId!,
                    segment.recorderName
                  );
                  handleOpenChange(false);
                },
                onDismiss: () => {
                  onDismiss?.(speakerId);
                  handleOpenChange(false);
                },
              }}
              scopeControl={scopeControl}
              defaultScope={defaultScope}
              mergeTargets={mergeTargets}
              onMergeWith={handleMergeWith}
              onRequestSplit={
                canSplit && onOpenSplit
                  ? () => {
                      closingForSplitRef.current = true;
                      handleOpenChange(false);
                      onOpenSplit();
                    }
                  : undefined
              }
              onSelectName={handleSelectClusterName}
              self={self}
              t={t}
            />
          </PopoverContent>
        </Popover>
        <button
          type="button"
          onClick={() =>
            onConfirm?.(
              speakerId,
              segment.suggestedName!,
              segment.suggestedProfileId!,
              segment.recorderName
            )
          }
          aria-label={t("notes.speaker.confirmSuggestion", { name: suggestedLabel })}
          title={t("notes.speaker.confirmSuggestion", { name: suggestedLabel })}
          className="p-0.5 rounded transition-colors cursor-pointer text-secondary hover:text-green hover:bg-green-surface/60 active:scale-95 outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <Check size={11} />
        </button>
        <button
          type="button"
          onClick={() => onDismiss?.(speakerId)}
          aria-label={t("notes.speaker.dismissSuggestion")}
          title={t("notes.speaker.dismissSuggestion")}
          className="p-0.5 rounded transition-colors cursor-pointer text-secondary hover:text-red hover:bg-red-surface/60 active:scale-95 outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <X size={11} />
        </button>
      </span>
    );
  }

  // A "You" stored on the segment was named where the note was recorded, so it
  // is the recorder; a "You" from this device's own mappings is the viewer.
  const shownName =
    resolvedName && !isNameFromMapping && isYouSpeakerName(resolvedName, t("notes.speaker.you"))
      ? recorderLabel
      : resolvedName;
  const displayLabel =
    shownName ||
    segment.speakerName ||
    (isOriginallyYou
      ? recorderLabel
      : t("notes.speaker.label", { n: getSpeakerNumber(speakerId) }));
  const isUnmapped = !resolvedName && !segment.speakerName;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            "inline-flex items-center text-[11px] font-medium mb-0.5 px-1.5 py-0.5 rounded-md outline-none cursor-pointer",
            "border border-default/70",
            "hover:bg-text-primary/5 hover:border-default/90 active:scale-[0.98]",
            "transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-focus",
            SPEAKER_COLORS[colorIdx],
            isUnmapped && "border-dashed",
            speakerState === "provisional" && "italic"
          )}
        >
          <span dir="auto">{displayLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" onCloseAutoFocus={handlePopoverCloseAutoFocus}>
        <SpeakerPicker
          speakerProfiles={speakerProfiles}
          participants={participants}
          assignableSpeakers={assignableSpeakers}
          onSelectCluster={handleAssignCluster}
          speakerContext={speakerContext}
          scopeControl={scopeControl}
          defaultScope={defaultScope}
          mergeTargets={mergeTargets}
          onMergeWith={handleMergeWith}
          onRequestSplit={
            canSplit && onOpenSplit
              ? () => {
                  closingForSplitRef.current = true;
                  handleOpenChange(false);
                  onOpenSplit();
                }
              : undefined
          }
          onSelectName={handleSelectClusterName}
          self={self}
          t={t}
        />
      </PopoverContent>
    </Popover>
  );
}

function SelectCheckbox({
  isSelected,
  onToggle,
  className,
}: {
  isSelected: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      aria-pressed={isSelected}
      className={cn(
        "w-4 h-4 rounded-full border flex items-center justify-center transition-all cursor-pointer",
        isSelected
          ? "border-brand-solid bg-brand-solid text-on-solid opacity-100"
          : "border-default/70 bg-surface-primary/80 opacity-0 group-hover:opacity-100 hover:border-text-primary/50",
        className
      )}
    >
      {isSelected && <Check size={10} strokeWidth={3} />}
    </button>
  );
}

export function SelectionBar({
  onClear,
  speakerProfiles,
  participants,
  onAssignName,
  onAssignCluster,
  segments,
  selectedSegments,
  speakerMappings,
  recorderLabel,
  t,
}: {
  onClear: () => void;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onAssignName: (name: string, email?: string | null, profileId?: number) => void;
  onAssignCluster?: (target: SpeakerMergeTarget) => void;
  segments?: TranscriptSegment[];
  selectedSegments: TranscriptSegment[];
  speakerMappings?: Record<string, string>;
  recorderLabel?: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const youLabel = t("notes.speaker.you");
  const offerSelf = selectedSegments.some(
    (segment) => !isSelfSideSegment(segment, speakerMappings, youLabel)
  );
  const assignableSpeakers = useMemo(() => {
    if (!onAssignCluster || !segments?.length) return [];
    const roster = extractMeetingSpeakerRoster({
      segments,
      speakerMappings,
      youLabel,
      recorderLabel: recorderLabel || youLabel,
      formatSpeakerNumber: (n) => t("notes.speaker.label", { n }),
      paletteSize: SPEAKER_COLORS.length,
    });
    return getAssignableUnnamedSpeakers(roster.entries, selectedSegments);
  }, [onAssignCluster, segments, speakerMappings, youLabel, recorderLabel, t, selectedSegments]);
  return (
    <div
      className="flex items-center gap-3 rounded-md border border-default/70 bg-surface-primary/95 backdrop-blur px-3 py-1.5 text-xs shadow-lg"
      style={{ animation: "agent-message-in 150ms ease-out both" }}
    >
      <span className="text-primary/70 tabular-nums">
        {t("notes.speaker.selected", { n: selectedSegments.length })}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-primary hover:bg-text-primary/10 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
          >
            <Users size={12} />
            {t("notes.speaker.assignTo")}
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0">
          <SpeakerPicker
            speakerProfiles={speakerProfiles}
            participants={participants}
            assignableSpeakers={assignableSpeakers}
            onSelectCluster={
              onAssignCluster
                ? (target) => {
                    onAssignCluster(target);
                    setOpen(false);
                  }
                : undefined
            }
            onSelectName={(name, email, profileId) => {
              onAssignName(name, email, profileId);
              setOpen(false);
            }}
            self={offerSelf ? "offer" : undefined}
            t={t}
          />
        </PopoverContent>
      </Popover>
      <button
        type="button"
        onClick={onClear}
        className="px-2 py-1 rounded-md text-secondary hover:bg-text-primary/5 hover:text-primary active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
      >
        {t("notes.speaker.deselectAll")}
      </button>
    </div>
  );
}

interface SegmentRowProps {
  segment: TranscriptSegment;
  selfSide: boolean;
  recorderLabel: string;
  sameSpeaker: boolean;
  isFirst: boolean;
  isNewest: boolean;
  colorIdx: number;
  isSelected: boolean;
  activeName?: string;
  isNameFromMapping: boolean;
  matchedProfile?: SpeakerProfileLite;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  clusterTurnCount: number;
  rosterEntry?: MeetingSpeakerRosterEntry;
  rosterEntries?: MeetingSpeakerRosterEntry[];
  isRecording?: boolean;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onSplitSegment?: (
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
    }
  ) => void;
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onAttachSpeakerEmail?: (profileId: number, email: string | null) => void;
  onToggleSelect?: (segmentId: string) => void;
  noteId?: number;
  isReviewing?: boolean;
  canPlay?: boolean;
  nextSegment?: TranscriptSegment;
  onToggleReview?: (segmentId: string | null) => void;
  onConfirmLine?: (segmentId: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

// Memoized so live partials (several per second) only re-render the two partial
// bubbles, not every settled row. Everything a row displays arrives as a prop
// whose identity/value only changes when that row's rendering changes. Only the
// arriving row animates in: a virtualized row remounts whenever it scrolls back
// into view, so older rows would replay their entrance.
const SegmentRow = memo(function SegmentRow({
  segment,
  selfSide,
  recorderLabel,
  sameSpeaker,
  isFirst,
  isNewest,
  colorIdx,
  isSelected,
  activeName,
  isNameFromMapping,
  matchedProfile,
  speakerProfiles,
  participants,
  clusterTurnCount,
  rosterEntry,
  rosterEntries,
  isRecording,
  onMapSpeaker,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onSplitSegment,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  noteId,
  isReviewing = false,
  canPlay = false,
  nextSegment,
  onToggleReview,
  onConfirmLine,
  t,
}: SegmentRowProps) {
  const [splitOpen, setSplitOpen] = useState(false);
  const [pickerSignal, setPickerSignal] = useState(0);
  const [speakerMenuOpen, setSpeakerMenuOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const hasSpeaker = !!segment.speaker;
  const isOriginallyYou = segment.speaker === "you";
  const isSystemSpeaker = hasSpeaker && !selfSide;
  // Only an in-person mic cluster may be the user: diarization can't tell which
  // voice is theirs. A call's remote voices never are, and its mic is already
  // "you", where naming one line remaps every line of the mic.
  const self =
    segment.source === "system" ? "exclude" : !selfSide && !isOriginallyYou ? "offer" : undefined;
  const selectable = !!onToggleSelect;

  const splitPoints = useMemo(
    () => (!isRecording && onSplitSegment ? findSentenceSplitPoints(segment.text) : []),
    [isRecording, onSplitSegment, segment.text]
  );
  const canSplit = splitPoints.length > 0 && !!onSplitSegment && !isRecording;

  // The user's own voice profile isn't a contact.
  const canAddContact =
    !!matchedProfile &&
    matchedProfile.id != null &&
    !matchedProfile.email &&
    !isYouSpeakerName(matchedProfile.display_name, t("notes.speaker.you")) &&
    !!onAttachSpeakerEmail;

  const isSplitOpen = canSplit && splitOpen;
  const rowRef = useRef<HTMLDivElement>(null);
  const splitTriggerRef = useRef<HTMLButtonElement>(null);
  // The editor's focused control unmounts with it: hand focus back to the
  // toggle (or to the row if splitting a 2-sentence turn removed the toggle).
  const closeSplit = () => {
    setSplitOpen(false);
    splitTriggerRef.current?.focus();
  };
  const confirmSplit = (
    splitIndex: number,
    secondSpeaker: Parameters<NonNullable<SegmentRowProps["onSplitSegment"]>>[2]
  ) => {
    onSplitSegment?.(segment.id, splitIndex, secondSpeaker);
    setSplitOpen(false);
    requestAnimationFrame(() => {
      if (splitTriggerRef.current?.isConnected) {
        splitTriggerRef.current.focus();
      } else if (rowRef.current?.isConnected) {
        const host = rowRef.current;
        host.tabIndex = -1;
        host.focus();
        host.addEventListener("blur", () => host.removeAttribute("tabindex"), { once: true });
      }
    });
  };
  const isContactOpen = canAddContact && contactOpen;
  const keepLabelVisible = isSplitOpen || speakerMenuOpen || isContactOpen || isReviewing;
  const canReview = Boolean(onToggleReview) && !isRecording;
  const youLabel = t("notes.speaker.you");
  const reviewGuess = !activeName && segment.suggestedName ? segment.suggestedName : undefined;
  const reviewName =
    activeName ||
    segment.speakerName ||
    reviewGuess ||
    (segment.speaker === "you" || (!segment.speaker && segment.source === "mic")
      ? segment.recorderName || recorderLabel
      : undefined);
  const reviewShownName =
    reviewName && isYouSpeakerName(reviewName, youLabel)
      ? segment.recorderName || recorderLabel
      : reviewName;

  useEffect(() => {
    if (!canSplit && splitOpen) {
      setSplitOpen(false);
    }
  }, [canSplit, splitOpen]);

  useEffect(() => {
    if (!canAddContact && contactOpen) {
      setContactOpen(false);
    }
  }, [canAddContact, contactOpen]);

  const splitTrigger = canSplit && (
    <button
      ref={splitTriggerRef}
      type="button"
      onClick={() => setSplitOpen((prev) => !prev)}
      aria-pressed={isSplitOpen}
      className={cn(
        "inline-flex items-center gap-0.5 mb-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-medium outline-none cursor-pointer",
        "transition-[color,background-color,opacity] duration-150 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-focus active:scale-[0.98]",
        isSplitOpen
          ? "bg-brand-solid/15 text-brand opacity-100"
          : "text-secondary/75 hover:text-primary hover:bg-text-primary/5",
        keepLabelVisible
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      )}
      title={t("notes.speaker.splitTurnAction")}
    >
      <GitFork size={10} aria-hidden="true" />
      <span>{t("notes.speaker.splitShort")}</span>
    </button>
  );

  const effectiveClusterTurnCount =
    onRenameRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1
      ? rosterEntry.turnCount
      : hasSpeaker
        ? clusterTurnCount
        : 1;
  const canLabelUnassignedSystem =
    !hasSpeaker && segment.source === "system" && !isRecording && Boolean(onAssignSegment);
  const labelElement =
    hasSpeaker || canLabelUnassignedSystem ? (
      <div className="flex items-center gap-1">
        <SpeakerLabel
          speakerId={segment.speaker ?? ""}
          segment={segment}
          resolvedName={activeName}
          isNameFromMapping={isNameFromMapping}
          speakerProfiles={speakerProfiles}
          participants={participants}
          colorIdx={colorIdx}
          isOriginallyYou={isOriginallyYou}
          recorderLabel={segment.recorderName || recorderLabel}
          self={self}
          clusterTurnCount={effectiveClusterTurnCount}
          rosterEntry={rosterEntry}
          rosterEntries={rosterEntries}
          isRecording={isRecording}
          canSplit={canSplit && !isSplitOpen}
          onOpenSplit={() => setSplitOpen(true)}
          onOpenChange={setSpeakerMenuOpen}
          onMap={onMapSpeaker}
          onRenameRosterEntry={onRenameRosterEntry}
          onAssignSegment={onAssignSegment}
          onAssignSegmentCluster={onAssignSegmentCluster}
          onMergeSpeakers={hasSpeaker ? onMergeSpeakers : undefined}
          onMergeRosterEntry={hasSpeaker ? onMergeRosterEntry : undefined}
          onConfirm={onConfirmSuggestion}
          onDismiss={onDismissSuggestion}
          openSignal={pickerSignal}
          t={t}
        />
        {canAddContact && matchedProfile && matchedProfile.id != null && (
          <AddContactButton
            profile={{ id: matchedProfile.id, display_name: matchedProfile.display_name }}
            onAttachEmail={onAttachSpeakerEmail!}
            onOpenChange={setContactOpen}
            t={t}
          />
        )}
        {splitTrigger}
      </div>
    ) : segment.source === "mic" ? (
      <div className="flex items-center gap-1">
        <span className="text-[11px] font-medium mb-0.5 px-1.5" dir="auto">
          {activeName && !isYouSpeakerName(activeName, t("notes.speaker.you"))
            ? activeName
            : segment.recorderName || recorderLabel}
        </span>
        {splitTrigger}
      </div>
    ) : splitTrigger ? (
      <div className="flex items-center gap-1">{splitTrigger}</div>
    ) : null;

  return (
    <div ref={rowRef} className="outline-none">
      <div
        className={cn(
          "group flex flex-col",
          selfSide ? "items-start" : "items-end",
          !sameSpeaker && !isFirst && "mt-2",
          selectable && (selfSide ? "ps-6" : "pe-6")
        )}
        style={isNewest ? { animation: "agent-message-in 200ms ease-out both" } : undefined}
      >
        {labelElement && !sameSpeaker && labelElement}
        {labelElement && sameSpeaker && (
          <div
            className={cn(
              "grid transition-[grid-template-rows,opacity] duration-150 ease-out",
              keepLabelVisible
                ? "grid-rows-[1fr] opacity-100 pointer-events-auto"
                : "grid-rows-[0fr] opacity-0 pointer-events-none group-hover:grid-rows-[1fr] group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:grid-rows-[1fr] group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
            )}
          >
            <div className="overflow-hidden">{labelElement}</div>
          </div>
        )}
        <div className="relative max-w-[80%]">
          {isSplitOpen ? (
            <InlineSplitTurnEditor
              text={segment.text}
              selfSide={selfSide}
              splitPoints={splitPoints}
              rosterEntries={rosterEntries ?? []}
              currentRosterKey={rosterEntry?.key}
              currentSpeakerId={segment.speaker}
              onConfirmSplit={confirmSplit}
              onCancel={closeSplit}
              t={t}
            />
          ) : (
            <div
              role={canReview ? "button" : undefined}
              tabIndex={canReview ? 0 : undefined}
              aria-expanded={canReview ? isReviewing : undefined}
              aria-label={canReview ? t("notes.review.openLine") : undefined}
              onClick={
                canReview
                  ? (event) => {
                      if (window.getSelection()?.toString()) return;
                      event.stopPropagation();
                      onToggleReview?.(isReviewing ? null : segment.id);
                    }
                  : undefined
              }
              onKeyDown={
                canReview
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onToggleReview?.(isReviewing ? null : segment.id);
                      }
                    }
                  : undefined
              }
              className={cn(
                "px-3 py-1.5 transition-colors",
                canReview
                  ? "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  : "cursor-default",
                isReviewing && "ring-2 ring-brand-solid/40",
                "text-[13px] leading-relaxed",
                selfSide
                  ? cn(
                      "bg-brand-solid/90 text-on-solid",
                      sameSpeaker ? "rounded-lg rounded-ss-sm" : "rounded-lg rounded-es-sm"
                    )
                  : cn(
                      "bg-surface-primary border border-default/70 text-primary",
                      sameSpeaker ? "rounded-lg rounded-se-sm" : "rounded-lg rounded-ee-sm",
                      isSystemSpeaker && cn("border-s-2", SPEAKER_BORDER_COLORS[colorIdx])
                    ),
                isSelected && "ring-2 ring-brand-solid/60"
              )}
            >
              <span dir="auto">{segment.text}</span>
            </div>
          )}
          {segment.speakerReviewed && !isSplitOpen && (
            <span
              className={cn(
                "absolute -bottom-1 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-green-solid text-on-solid",
                selfSide ? "-end-1" : "-start-1"
              )}
              title={t("notes.review.reviewed")}
              aria-label={t("notes.review.reviewed")}
            >
              <Check size={9} />
            </span>
          )}
          {selectable && !isSplitOpen && (
            <SelectCheckbox
              isSelected={isSelected}
              onToggle={() => onToggleSelect?.(segment.id)}
              className={cn("absolute top-1.5", selfSide ? "-start-6" : "-end-6")}
            />
          )}
        </div>
        {isReviewing && !isSplitOpen && (
          <LineReviewBar
            noteId={noteId}
            segment={segment}
            nextSegment={nextSegment}
            canPlay={canPlay}
            name={reviewShownName}
            isGuess={Boolean(reviewGuess)}
            selfSide={selfSide}
            onConfirm={onConfirmLine && reviewName ? () => onConfirmLine(segment.id) : undefined}
            onSomeoneElse={
              hasSpeaker || canLabelUnassignedSystem
                ? () => setPickerSignal((value) => value + 1)
                : undefined
            }
            onSplit={canSplit ? () => setSplitOpen(true) : undefined}
            onClose={() => onToggleReview?.(null)}
          />
        )}
      </div>
    </div>
  );
});

interface MeetingTranscriptChatProps {
  segments: TranscriptSegment[];
  micPartial?: string;
  systemPartial?: string;
  systemPartialSpeakerId?: string | null;
  systemPartialSpeakerName?: string | null;
  speakerMappings?: Record<string, string>;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  selectedSegmentIds?: Set<string>;
  isRecording?: boolean;
  isDiarizing?: boolean;
  sessionDiarizationEnabled?: boolean;
  sessionExpectedCount?: number;
  sessionSharedMic?: boolean;
  userTouchedStepper?: boolean;
  liveSpeakerDetectionActive?: boolean;
  onSetSessionSharedMic?: (sharedMic: boolean) => void;
  onSetSessionExpectedCount?: (count: number) => void;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onSplitSegment?: (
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
    }
  ) => void;
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onAttachSpeakerEmail?: (profileId: number, email: string | null) => void;
  onToggleSelect?: (segmentId: string) => void;
  showSpeakerRoster?: boolean;
  contentClassName?: string;
  /** Label for the recorder's own lines; "You" unless the note is someone else's. */
  recorderLabel?: string;
  /** The live recording's microphone is muted; system audio is still transcribed. */
  micMuted?: boolean;
  noteId?: number;
  onConfirmLine?: (segmentId: string) => void;
}

export function MeetingTranscriptChat({
  segments,
  micPartial,
  systemPartial,
  systemPartialSpeakerId,
  systemPartialSpeakerName,
  speakerMappings,
  speakerProfiles,
  participants,
  selectedSegmentIds,
  isRecording,
  isDiarizing,
  sessionDiarizationEnabled = true,
  sessionExpectedCount = 2,
  sessionSharedMic = false,
  userTouchedStepper = false,
  liveSpeakerDetectionActive = false,
  onSetSessionSharedMic,
  onSetSessionExpectedCount,
  onMapSpeaker,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onSplitSegment,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  showSpeakerRoster,
  contentClassName,
  recorderLabel: recorderLabelProp,
  micMuted = false,
  noteId,
  onConfirmLine,
}: MeetingTranscriptChatProps) {
  const { t } = useTranslation();
  const canReviewLines = Boolean(onConfirmLine) && !isRecording && !isDiarizing;
  const recording = useMeetingRecordingInfo(noteId, canReviewLines);
  const [reviewSegmentId, setReviewSegmentId] = useState<string | null>(null);
  const recordingDaysLeft =
    recording.hasRecording && recording.expiresAt != null
      ? Math.max(0, Math.ceil((recording.expiresAt - Date.now()) / 86400000))
      : null;
  useEffect(() => {
    if (reviewSegmentId && !segments.some((segment) => segment.id === reviewSegmentId)) {
      setReviewSegmentId(null);
    }
  }, [reviewSegmentId, segments]);
  const hasContent = segments.length > 0 || Boolean(micPartial) || Boolean(systemPartial);
  // The scroller mounts only once content exists, and a recording opens with
  // partials before its first final segment — the follow effect must re-run on
  // that mount too, or it runs against a null node and never attaches its
  // resize observer.
  const followDep = useMemo(() => ({ segments, hasContent }), [segments, hasContent]);
  const {
    scrollRef,
    handleScroll,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  } = useStickToBottom<HTMLDivElement>(followDep);

  // Rows are keyed by segment id, not index: segments are inserted by timestamp
  // and retracted mid-list, which would misalign an index-keyed size cache.
  const virtualizer = useVirtualizer({
    count: segments.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_PX,
    getItemKey: (index) => segments[index].id,
    initialRect: INITIAL_VIEWPORT_RECT,
    overscan: 8,
  });
  const totalSize = virtualizer.getTotalSize();

  const systemPartialSpeakerLabel =
    systemPartialSpeakerName ||
    (systemPartialSpeakerId
      ? t("notes.speaker.label", { n: getSpeakerNumber(systemPartialSpeakerId) })
      : undefined);
  const systemPartialSpeakerState = systemPartialSpeakerId
    ? systemPartialSpeakerName
      ? "confirmed"
      : "provisional"
    : undefined;

  // Per-segment derivations hoisted out of the row map: rows receive them as
  // stable props, so partial ticks (which change neither input) skip every row.
  const youLabel = t("notes.speaker.you");
  const recorderLabel = recorderLabelProp ?? youLabel;
  const rowMeta = useMemo(
    () =>
      segments.map((segment) => ({
        key: `${getEffectiveSpeakerKey(segment, speakerMappings, youLabel)}:${segment.recorderName ?? ""}`,
        activeName: resolveSegmentSpeakerName(segment, speakerMappings),
        isNameFromMapping: !!resolveMappedSpeakerName(segment, speakerMappings),
        selfSide: isSelfSideSegment(segment, speakerMappings, youLabel),
      })),
    [segments, speakerMappings, youLabel]
  );

  const colorByKey = useMemo(() => {
    const map = new Map<string, number>();
    let nextIdx = 0;
    segments.forEach((segment, i) => {
      if (segment.source === "mic" && !segment.speaker) return;
      // Bubbles on the user's side aren't colored, so they take no slot.
      if (rowMeta[i].selfSide) return;
      const key = rowMeta[i].key;
      if (!map.has(key)) {
        map.set(key, nextIdx % SPEAKER_COLORS.length);
        nextIdx += 1;
      }
    });
    return map;
  }, [segments, rowMeta]);

  // First profile with an id per display name — mirrors the .find() each row did.
  const profilesByName = useMemo(() => {
    const map = new Map<string, SpeakerProfileLite>();
    for (const profile of speakerProfiles ?? []) {
      if (profile.id != null && !map.has(profile.display_name)) {
        map.set(profile.display_name, profile);
      }
    }
    return map;
  }, [speakerProfiles]);

  const roster = useMemo(
    () =>
      extractMeetingSpeakerRoster({
        segments,
        speakerMappings,
        youLabel,
        recorderLabel,
        formatSpeakerNumber: (n) => t("notes.speaker.label", { n }),
        colorByKey,
        paletteSize: SPEAKER_COLORS.length,
      }),
    [segments, speakerMappings, youLabel, recorderLabel, t, colorByKey]
  );

  const rosterByKey = useMemo(() => {
    const map = new Map<string, MeetingSpeakerRosterEntry>();
    for (const entry of roster.entries) {
      map.set(entry.key, entry);
    }
    return map;
  }, [roster.entries]);

  const shouldRenderRoster =
    (showSpeakerRoster ?? Boolean(onMapSpeaker)) &&
    roster.hasRemoteOrDiarizedSpeakers &&
    roster.entries.length > 0;

  const micMutedStatus = isRecording && micMuted && (
    <span
      role="status"
      className="flex items-center gap-1 rounded-md bg-amber-surface px-1.5 py-0.5 text-xs text-amber"
    >
      <MicOff size={12} className="shrink-0 text-amber-solid" />
      {t("notes.editor.micMuted")}
    </span>
  );

  const showSpeakerBar = Boolean(isDiarizing || (isRecording && sessionDiarizationEnabled));

  const showAssumedHint =
    !isDiarizing &&
    sessionExpectedCount === 2 &&
    !(participants && participants.length > 0) &&
    !userTouchedStepper;

  const speakerBar = showSpeakerBar && (
    <div className={cn("shrink-0 px-4 pt-2 mb-1.5", contentClassName)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 rounded-lg border border-default/70 bg-surface-primary/40 text-xs text-primary">
        <div className="flex items-center gap-1.5 min-w-0">
          {isDiarizing ? (
            <Loader2 size={12} className="animate-spin text-secondary shrink-0" />
          ) : (
            <Sparkles size={12} className="shrink-0 text-brand-solid" />
          )}
          <span className="truncate">
            {isDiarizing ? t("notes.speaker.pill.finalizing") : t("notes.speaker.pill.identifying")}
          </span>
          {showAssumedHint && (
            <span className="text-secondary truncate">
              {/* The capture device can be active while the room is silent or
                  the identification model is unavailable. */}
              {t(
                liveSpeakerDetectionActive
                  ? "notes.speaker.pill.assumedHintAuto"
                  : "notes.speaker.pill.assumedHint"
              )}
            </span>
          )}
        </div>
        {micMutedStatus}
        <div className="flex-1" />
        {!isDiarizing && (
          <div className="flex items-center gap-1.5">
            <span className="text-secondary">{t("notes.speaker.pill.speakersLabel")}</span>
            <div className="flex items-center gap-0.5 rounded-md border border-default bg-surface-primary/60">
              <button
                type="button"
                onClick={() => onSetSessionExpectedCount?.(sessionExpectedCount - 1)}
                disabled={sessionExpectedCount <= 1}
                className="px-1.5 py-0.5 rounded-s-md cursor-pointer hover:bg-state-hover active:scale-95 focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:text-secondary/35 disabled:pointer-events-none transition-colors"
                aria-label={t("notes.speaker.pill.decAria")}
              >
                −
              </button>
              <span className="px-1.5 tabular-nums" aria-live="polite">
                {sessionExpectedCount === 1
                  ? t("notes.speaker.pill.justYou")
                  : sessionExpectedCount}
              </span>
              <button
                type="button"
                onClick={() => onSetSessionExpectedCount?.(sessionExpectedCount + 1)}
                disabled={sessionExpectedCount >= MAX_SPEAKER_COUNT}
                className="px-1.5 py-0.5 rounded-e-md cursor-pointer hover:bg-state-hover active:scale-95 focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:text-secondary/35 disabled:pointer-events-none transition-colors"
                aria-label={t("notes.speaker.pill.incAria")}
              >
                +
              </button>
            </div>
          </div>
        )}
        {!isDiarizing && (
          <Tooltip content={t("notes.speaker.pill.sharedMicTooltip")}>
            <div className="flex items-center gap-1.5">
              <span
                onClick={() => onSetSessionSharedMic?.(!sessionSharedMic)}
                className="inline-flex items-center gap-1 text-secondary hover:text-primary active:scale-[0.98] cursor-pointer select-none transition-colors"
              >
                <Users size={11} className="shrink-0" />
                <span>{t("notes.speaker.pill.sharedMic")}</span>
              </span>
              <div className="scale-75 -my-1">
                <Toggle
                  ariaLabel={t("notes.speaker.pill.sharedMicAria")}
                  checked={sessionSharedMic}
                  onChange={(next) => onSetSessionSharedMic?.(next)}
                />
              </div>
            </div>
          </Tooltip>
        )}
      </div>
    </div>
  );

  if (!hasContent) {
    return (
      <div className="h-full flex flex-col">
        {speakerBar}
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-5">
          <p className="text-xs text-secondary/70 select-none">
            {t("notes.editor.conversationWillAppear")}
          </p>
          {!showSpeakerBar && micMutedStatus}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      {speakerBar}
      {!showSpeakerBar && micMutedStatus && (
        <div className={cn("shrink-0 px-4 pt-2 mb-1.5 flex", contentClassName)}>
          {micMutedStatus}
        </div>
      )}
      {canReviewLines && recordingDaysLeft != null && (
        <div className={cn("shrink-0 px-4 pt-2", contentClassName)}>
          <p className="text-[11px] text-tertiary">
            {recordingDaysLeft === 0
              ? t("notes.review.recordingKeptToday")
              : t("notes.review.recordingKept", { count: recordingDaysLeft })}
          </p>
        </div>
      )}
      {shouldRenderRoster && (
        <MeetingSpeakerRosterBar
          entries={roster.entries}
          speakerProfiles={speakerProfiles}
          participants={participants}
          isRecording={Boolean(isRecording || isDiarizing)}
          onMapSpeaker={onMapSpeaker}
          onRenameRosterEntry={onRenameRosterEntry}
          onConfirmSuggestion={onConfirmSuggestion}
          onDismissSuggestion={onDismissSuggestion}
          onMergeSpeakers={onMergeSpeakers}
          onMergeRosterEntry={onMergeRosterEntry}
          contentClassName={contentClassName}
          t={t}
        />
      )}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className="flex-1 min-h-0 overflow-y-auto pt-2 agent-chat-scroll pb-[var(--floating-inset,96px)]"
      >
        <div className={cn("px-4", contentClassName)}>
          <div style={{ height: totalSize, width: "100%", position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const i = virtualItem.index;
              const segment = segments[i];
              const { key, activeName, isNameFromMapping, selfSide } = rowMeta[i];
              const isSystemSpeaker = !!segment.speaker && !selfSide;
              return (
                <div
                  key={segment.id}
                  data-index={i}
                  ref={virtualizer.measureElement}
                  className="pb-1.5"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  <SegmentRow
                    segment={segment}
                    selfSide={selfSide}
                    recorderLabel={recorderLabel}
                    sameSpeaker={
                      i > 0 &&
                      rowMeta[i - 1].key === key &&
                      rowMeta[i - 1].selfSide === selfSide &&
                      (rowMeta[i - 1].isNameFromMapping === isNameFromMapping ||
                        !isYouSpeakerName(activeName ?? "", youLabel) ||
                        (segment.recorderName || recorderLabel) === youLabel)
                    }
                    isFirst={i === 0}
                    isNewest={i === segments.length - 1}
                    colorIdx={isSystemSpeaker ? (colorByKey.get(key) ?? 0) : 0}
                    isSelected={selectedSegmentIds?.has(segment.id) ?? false}
                    activeName={activeName}
                    isNameFromMapping={isNameFromMapping}
                    matchedProfile={activeName ? profilesByName.get(activeName) : undefined}
                    speakerProfiles={speakerProfiles}
                    participants={participants}
                    clusterTurnCount={
                      segment.speaker ? (roster.turnCountBySpeakerId.get(segment.speaker) ?? 1) : 1
                    }
                    rosterEntry={rosterByKey.get(key)}
                    rosterEntries={roster.entries}
                    isRecording={Boolean(isRecording || isDiarizing)}
                    onMapSpeaker={onMapSpeaker}
                    onRenameRosterEntry={onRenameRosterEntry}
                    onAssignSegment={onAssignSegment}
                    onAssignSegmentCluster={onAssignSegmentCluster}
                    onMergeSpeakers={onMergeSpeakers}
                    onMergeRosterEntry={onMergeRosterEntry}
                    onSplitSegment={onSplitSegment}
                    onConfirmSuggestion={onConfirmSuggestion}
                    onDismissSuggestion={onDismissSuggestion}
                    onAttachSpeakerEmail={onAttachSpeakerEmail}
                    onToggleSelect={onToggleSelect}
                    noteId={noteId}
                    isReviewing={reviewSegmentId === segment.id}
                    canPlay={recording.hasRecording}
                    nextSegment={reviewSegmentId === segment.id ? segments[i + 1] : undefined}
                    onToggleReview={canReviewLines ? setReviewSegmentId : undefined}
                    onConfirmLine={canReviewLines ? onConfirmLine : undefined}
                    t={t}
                  />
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-1.5">
            {[
              { text: micPartial, source: "mic" as const, speakerLabel: undefined },
              {
                text: systemPartial,
                source: "system" as const,
                speakerLabel: systemPartialSpeakerLabel,
              },
            ].map(
              ({ text, source, speakerLabel }) =>
                text && (
                  <PartialBubble
                    key={source}
                    text={text}
                    source={source}
                    speakerLabel={speakerLabel}
                    speakerState={source === "system" ? systemPartialSpeakerState : undefined}
                    t={t}
                  />
                )
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
