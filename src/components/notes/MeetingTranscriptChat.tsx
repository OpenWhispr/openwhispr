import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Loader2, MicOff, Sparkles, Users, X } from "../icons";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { Popover, PopoverTrigger, PopoverContent } from "../ui/popover";
import { Toggle } from "../ui/toggle";
import { cn } from "../lib/utils";
import { MAX_SPEAKER_COUNT } from "../../constants/speakerDetection.json";
import type { TranscriptSegment } from "../../stores/meetingRecordingStore";
import type { MeetingDiarizationProgress } from "../../types/electron";
import {
  isSelfSideSegment,
  isTranscriptSpeakerLocked,
  isYouSpeakerName,
  resolveMappedSpeakerName,
  resolveSegmentSpeakerName,
  type TranscriptSpeakerStatus,
} from "../../utils/transcriptSpeakerState";

export const REPEAT_SPEAKER_LABEL_INTERVAL = 5;
export const REPEAT_SPEAKER_LABEL_ELAPSED_SEC = 45;

function elapsedSecondsBetween(prevTs?: number, currTs?: number): number {
  if (typeof prevTs !== "number" || typeof currTs !== "number") return 0;
  const delta = currTs - prevTs;
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return prevTs > 1e9 && currTs > 1e9 ? delta / 1000 : delta;
}

const DIARIZATION_STAGE_KEYS: Record<string, string> = {
  queued: "notes.speaker.pill.stageQueued",
  preparing: "notes.speaker.pill.stagePreparing",
  segmenting: "notes.speaker.pill.stageSegmenting",
  embedding: "notes.speaker.pill.stageEmbedding",
  clustering: "notes.speaker.pill.stageClustering",
  matching: "notes.speaker.pill.stageMatching",
  finalizing: "notes.speaker.pill.finalizing",
};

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

const SPEAKER_COLORS = [
  "text-blue-400",
  "text-green-400",
  "text-purple-400",
  "text-orange-400",
  "text-pink-400",
  "text-cyan-400",
  "text-yellow-400",
  "text-red-400",
];

const SPEAKER_BORDER_COLORS = [
  "border-s-blue-400/50",
  "border-s-green-400/50",
  "border-s-purple-400/50",
  "border-s-orange-400/50",
  "border-s-pink-400/50",
  "border-s-cyan-400/50",
  "border-s-yellow-400/50",
  "border-s-red-400/50",
];

// One unlabelled line of transcript; measureElement corrects each row on mount.
const ESTIMATED_ROW_PX = 56;
// Renders a screenful before the scroll element has been measured, instead of
// an empty list for one frame. Replaced by the real rect on mount.
const INITIAL_VIEWPORT_RECT = { width: 400, height: 600 };

const getEffectiveSpeakerKey = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string => {
  const name = resolveSegmentSpeakerName(segment, speakerMappings);
  if (name) return `name:${name.toLowerCase()}`;
  if (segment.speaker) return `id:${segment.speaker}`;
  return `src:${segment.source}`;
};

const getSpeakerNumber = (speakerId: string) => {
  const match = speakerId.match(/speaker_(\d+)/);
  return match ? Number(match[1]) + 1 : 1;
};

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

const isLikelyEmail = (value: string) => /.+@.+\..+/.test(value.trim());

const nameFromEmail = (email: string) => email.split("@")[0] || email;

interface SpeakerProfileLite {
  id?: number;
  display_name: string;
  email: string | null;
}

interface SpeakerPickerProps {
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onSelectName: (name: string, email?: string | null, profileId?: number) => void;
  // "offer": a voice that may be the user's gets a "This is me" row, which the
  // user's own voice profile folds into. "exclude": a call's remote voice is
  // never the user, so it can't be named after them.
  self?: "offer" | "exclude";
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function AddContactButton({
  profile,
  onAttachEmail,
  t,
}: {
  profile: { id: number; display_name: string };
  onAttachEmail: (profileId: number, email: string | null) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");

  const canSave = isLikelyEmail(draft);

  const submit = () => {
    if (!canSave) return;
    onAttachEmail(profile.id, draft.trim().toLowerCase());
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDraft("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          className={cn(
            "inline-flex items-center mb-0.5 px-1.5 py-0.5 rounded-md text-[11px] outline-none cursor-pointer",
            "border border-dashed border-default/70",
            "text-primary/50 hover:text-primary hover:border-default/90",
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
              setOpen(false);
            }
          }}
          placeholder={t("notes.speaker.emailPlaceholder")}
          className={cn(
            "w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary",
            "placeholder:text-primary/45 outline-none",
            "border border-default/70 focus:border-default/90 transition-colors"
          )}
          autoFocus
          type="email"
        />
        <div className="flex justify-end gap-1 mt-2">
          <button
            onClick={() => setOpen(false)}
            className="px-2 py-1 rounded text-[11px] text-primary/50 hover:text-primary hover:bg-text-primary/5 transition-colors cursor-pointer"
          >
            {t("notes.speaker.cancel")}
          </button>
          <button
            onClick={submit}
            disabled={!canSave}
            className={cn(
              "px-2 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer",
              "bg-brand-solid text-on-solid hover:bg-brand-solid/90",
              "disabled:bg-brand-solid/20 disabled:text-on-solid/40 disabled:pointer-events-none"
            )}
          >
            {t("notes.speaker.save")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function SpeakerPicker({
  speakerProfiles,
  participants,
  onSelectName,
  self,
  t,
}: SpeakerPickerProps) {
  const [search, setSearch] = useState("");
  const lower = search.toLowerCase();
  const trimmed = search.trim();
  const trimmedLower = trimmed.toLowerCase();

  const youLabel = t("notes.speaker.you");
  const youLower = youLabel.trim().toLowerCase();
  const thisIsMe = t("notes.speaker.thisIsMe");
  const selfProfiles = self
    ? (speakerProfiles || []).filter((p) => isYouSpeakerName(p.display_name, youLabel))
    : [];
  // Naming the speaker after the existing profile adds this voice to it rather
  // than to a second "You" profile.
  const selfProfile = selfProfiles.find((p) => p.id != null) ?? selfProfiles[0];
  const matchesSelf =
    !!self &&
    !!trimmed &&
    (isYouSpeakerName(trimmed, youLabel) ||
      selfProfiles.some((p) => p.email?.toLowerCase() === trimmedLower));
  const showSelf =
    self === "offer" &&
    (!trimmed ||
      matchesSelf ||
      youLower.includes(trimmedLower) ||
      thisIsMe.toLowerCase().includes(trimmedLower) ||
      !!selfProfile?.email?.toLowerCase().includes(trimmedLower));

  const filteredParticipants = (participants || []).filter(
    (p) =>
      !search ||
      (p.displayName || "").toLowerCase().includes(lower) ||
      p.email.toLowerCase().includes(lower)
  );
  const filteredProfiles = (speakerProfiles || []).filter(
    (p) =>
      !selfProfiles.includes(p) &&
      (!search ||
        p.display_name.toLowerCase().includes(lower) ||
        (p.email && p.email.toLowerCase().includes(lower)))
  );

  const hasExactMatch =
    matchesSelf ||
    filteredParticipants.some(
      (p) =>
        (p.displayName || "").toLowerCase() === trimmedLower ||
        p.email.toLowerCase() === trimmedLower
    ) ||
    filteredProfiles.some(
      (p) =>
        p.display_name.toLowerCase() === trimmedLower ||
        (p.email && p.email.toLowerCase() === trimmedLower)
    );
  const canCreate = !!trimmed && !hasExactMatch;
  const inputIsEmail = isLikelyEmail(trimmed);

  const submitCreate = () => {
    if (!canCreate) return;
    if (inputIsEmail) {
      const email = trimmed.toLowerCase();
      onSelectName(nameFromEmail(email), email);
    } else {
      onSelectName(trimmed, null);
    }
    setSearch("");
  };

  const selectSelf = () =>
    onSelectName(
      selfProfile?.display_name ?? youLabel,
      selfProfile?.email ?? null,
      selfProfile?.id
    );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    if (showSelf && matchesSelf) {
      e.preventDefault();
      selectSelf();
    } else if (canCreate) {
      e.preventDefault();
      submitCreate();
    }
  };

  const isEmpty =
    !showSelf && !filteredParticipants.length && !filteredProfiles.length && !canCreate;

  return (
    <>
      <div className="p-2 border-b border-default/70">
        <input
          dir="auto"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("notes.speaker.nameOrEmailPlaceholder")}
          className="w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
          autoFocus
        />
      </div>
      <div className="max-h-52 overflow-y-auto">
        {showSelf && (
          <div className="p-1 border-b border-default/70">
            <button
              onClick={selectSelf}
              className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 transition-colors cursor-pointer"
            >
              <span dir="auto" className="truncate flex-1 text-start">
                {thisIsMe}
              </span>
            </button>
          </div>
        )}
        {filteredParticipants.length > 0 && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.meetingAttendees")}
            </div>
            {filteredParticipants.slice(0, 5).map((p) => (
              <button
                key={p.email}
                onClick={() => onSelectName(p.displayName || p.email.split("@")[0], p.email)}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 transition-colors cursor-pointer"
              >
                <span dir="auto" className="truncate flex-1 text-start">
                  {p.displayName || p.email}
                </span>
                {p.displayName && (
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {p.email}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {filteredProfiles.length > 0 && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.knownSpeakers")}
            </div>
            {filteredProfiles.slice(0, 5).map((p) => (
              <button
                key={p.id ?? `name-${p.display_name}`}
                onClick={() => onSelectName(p.display_name, p.email, p.id)}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 transition-colors cursor-pointer"
              >
                <span dir="auto" className="truncate flex-1 text-start">
                  {p.display_name}
                </span>
                {p.email && (
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {p.email}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {canCreate && (
          <div className="p-1">
            <button
              onClick={submitCreate}
              className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 transition-colors cursor-pointer"
            >
              <span className="text-primary/50 shrink-0">{t("notes.speaker.createNewPrefix")}</span>
              {inputIsEmail ? (
                <>
                  <span dir="auto" className="text-primary truncate">
                    {nameFromEmail(trimmed)}
                  </span>
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {trimmed.toLowerCase()}
                  </span>
                </>
              ) : (
                <span dir="auto" className="text-primary truncate">
                  {trimmed}
                </span>
              )}
            </button>
          </div>
        )}
        {isEmpty && (
          <div className="px-3 py-4 text-center text-[11px] text-primary/45">
            {t("notes.speaker.nameOrEmailPlaceholder")}
          </div>
        )}
      </div>
    </>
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
  onMap,
  onConfirm,
  onDismiss,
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
  onMap?: (
    speakerId: string,
    name: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onConfirm?: (speakerId: string, name: string, profileId: number, recorderName?: string) => void;
  onDismiss?: (speakerId: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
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

  if (hasSuggestion) {
    return (
      <span className="group inline-flex items-center gap-1 mb-0.5 px-1">
        <span dir="auto" className="text-[11px] font-medium italic text-secondary/70">
          {isYouSpeakerName(segment.suggestedName!, t("notes.speaker.you"))
            ? recorderLabel
            : segment.suggestedName}
        </span>
        <button
          onClick={() =>
            onConfirm?.(
              speakerId,
              segment.suggestedName!,
              segment.suggestedProfileId!,
              segment.recorderName
            )
          }
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded transition-opacity cursor-pointer text-secondary hover:text-green"
        >
          <Check size={12} />
        </button>
        <button
          onClick={() => onDismiss?.(speakerId)}
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded transition-opacity cursor-pointer text-secondary hover:text-red"
        >
          <X size={12} />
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            "inline-flex items-center text-[11px] font-medium mb-0.5 px-1.5 py-0.5 rounded-md outline-none cursor-pointer",
            "border border-default/70",
            "hover:bg-text-primary/5 hover:border-default/90",
            "transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-focus",
            SPEAKER_COLORS[colorIdx],
            isUnmapped && "border-dashed",
            speakerState === "provisional" && "italic"
          )}
        >
          <span dir="auto">{displayLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0">
        <SpeakerPicker
          speakerProfiles={speakerProfiles}
          participants={participants}
          onSelectName={(name, email, profileId) => {
            if (segment.recorderName)
              onMap?.(speakerId, name, email, profileId, segment.recorderName);
            else onMap?.(speakerId, name, email, profileId);
            setOpen(false);
          }}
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
  selectedSegments,
  speakerMappings,
  t,
}: {
  onClear: () => void;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onAssignName: (name: string, email?: string | null, profileId?: number) => void;
  selectedSegments: TranscriptSegment[];
  speakerMappings?: Record<string, string>;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const offerSelf = selectedSegments.some(
    (segment) => !isSelfSideSegment(segment, speakerMappings, t("notes.speaker.you"))
  );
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
          <button className="inline-flex items-center gap-1 px-2 py-1 rounded text-primary hover:bg-text-primary/10 transition-colors cursor-pointer">
            <Users size={12} />
            {t("notes.speaker.assignTo")}
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0">
          <SpeakerPicker
            speakerProfiles={speakerProfiles}
            participants={participants}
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
        onClick={onClear}
        className="px-2 py-1 rounded text-secondary hover:bg-text-primary/5 hover:text-primary transition-colors cursor-pointer"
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
  repeatLabel: boolean;
  isFirst: boolean;
  isNewest: boolean;
  colorIdx: number;
  isSelected: boolean;
  activeName?: string;
  isNameFromMapping: boolean;
  matchedProfile?: SpeakerProfileLite;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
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
  repeatLabel,
  isFirst,
  isNewest,
  colorIdx,
  isSelected,
  activeName,
  isNameFromMapping,
  matchedProfile,
  speakerProfiles,
  participants,
  onMapSpeaker,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  t,
}: SegmentRowProps) {
  const hasSpeaker = !!segment.speaker;
  const isOriginallyYou = segment.speaker === "you";
  const isSystemSpeaker = hasSpeaker && !selfSide;
  // Only an in-person mic cluster may be the user: diarization can't tell which
  // voice is theirs. A call's remote voices never are, and its mic is already
  // "you", where naming one line remaps every line of the mic.
  const self =
    segment.source === "system" ? "exclude" : !selfSide && !isOriginallyYou ? "offer" : undefined;
  const selectable = !!onToggleSelect;

  // The user's own voice profile isn't a contact.
  const canAddContact =
    !!matchedProfile &&
    matchedProfile.id != null &&
    !matchedProfile.email &&
    !isYouSpeakerName(matchedProfile.display_name, t("notes.speaker.you")) &&
    !!onAttachSpeakerEmail;

  const labelElement = hasSpeaker ? (
    <div className="flex items-center gap-1">
      <SpeakerLabel
        speakerId={segment.speaker!}
        segment={segment}
        resolvedName={activeName}
        isNameFromMapping={isNameFromMapping}
        speakerProfiles={speakerProfiles}
        participants={participants}
        colorIdx={colorIdx}
        isOriginallyYou={isOriginallyYou}
        recorderLabel={segment.recorderName || recorderLabel}
        self={self}
        onMap={onMapSpeaker}
        onConfirm={onConfirmSuggestion}
        onDismiss={onDismissSuggestion}
        t={t}
      />
      {canAddContact && matchedProfile && matchedProfile.id != null && (
        <AddContactButton
          profile={{ id: matchedProfile.id, display_name: matchedProfile.display_name }}
          onAttachEmail={onAttachSpeakerEmail!}
          t={t}
        />
      )}
    </div>
  ) : segment.source === "mic" ? (
    <span className="text-[11px] font-medium mb-0.5 px-1.5" dir="auto">
      {activeName && !isYouSpeakerName(activeName, t("notes.speaker.you"))
        ? activeName
        : segment.recorderName || recorderLabel}
    </span>
  ) : null;

  return (
    <div
      className={cn(
        "group flex flex-col",
        selfSide ? "items-start" : "items-end",
        !sameSpeaker && !isFirst && "mt-2",
        sameSpeaker && repeatLabel && "mt-1.5",
        selectable && (selfSide ? "ps-6" : "pe-6")
      )}
      style={isNewest ? { animation: "agent-message-in 200ms ease-out both" } : undefined}
    >
      {labelElement && (!sameSpeaker || repeatLabel) && labelElement}
      {labelElement && sameSpeaker && !repeatLabel && (
        <div
          className={cn(
            "grid grid-rows-[0fr] opacity-0 pointer-events-none transition-[grid-template-rows,opacity] duration-150 ease-out",
            "group-hover:grid-rows-[1fr] group-hover:opacity-100 group-hover:pointer-events-auto"
          )}
        >
          <div className="overflow-hidden">{labelElement}</div>
        </div>
      )}
      <div className="relative max-w-[80%]">
        <div
          className={cn(
            "px-3 py-1.5 cursor-default transition-colors",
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
        {selectable && (
          <SelectCheckbox
            isSelected={isSelected}
            onToggle={() => onToggleSelect?.(segment.id)}
            className={cn("absolute top-1.5", selfSide ? "-start-6" : "-end-6")}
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
  diarizationProgress?: MeetingDiarizationProgress | null;
  sessionDiarizationEnabled?: boolean;
  sessionExpectedCount?: number;
  userTouchedStepper?: boolean;
  liveSpeakerDetectionActive?: boolean;
  onSetSessionDiarizationEnabled?: (enabled: boolean) => void;
  onSetSessionExpectedCount?: (count: number) => void;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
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
  contentClassName?: string;
  /** Label for the recorder's own lines; "You" unless the note is someone else's. */
  recorderLabel?: string;
  /** The live recording's microphone is muted; system audio is still transcribed. */
  micMuted?: boolean;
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
  diarizationProgress = null,
  sessionDiarizationEnabled = true,
  sessionExpectedCount = 2,
  userTouchedStepper = false,
  liveSpeakerDetectionActive: _liveSpeakerDetectionActive = false,
  onSetSessionDiarizationEnabled,
  onSetSessionExpectedCount,
  onMapSpeaker,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  contentClassName,
  recorderLabel: recorderLabelProp,
  micMuted = false,
}: MeetingTranscriptChatProps) {
  const { t } = useTranslation();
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
        key: `${getEffectiveSpeakerKey(segment, speakerMappings)}:${segment.recorderName ?? ""}`,
        activeName: resolveSegmentSpeakerName(segment, speakerMappings),
        isNameFromMapping: !!resolveMappedSpeakerName(segment, speakerMappings),
        selfSide: isSelfSideSegment(segment, speakerMappings, youLabel),
      })),
    [segments, speakerMappings, youLabel]
  );

  const rowPresentation = useMemo(() => {
    const result: Array<{ sameSpeaker: boolean; repeatLabel: boolean }> = [];
    let bubblesSinceLabel = 0;
    let lastLabelTimestamp: number | undefined;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const { key, activeName, isNameFromMapping, selfSide } = rowMeta[i];
      const sameSpeaker =
        i > 0 &&
        rowMeta[i - 1].key === key &&
        rowMeta[i - 1].selfSide === selfSide &&
        (rowMeta[i - 1].isNameFromMapping === isNameFromMapping ||
          !isYouSpeakerName(activeName ?? "", youLabel) ||
          (segment.recorderName || recorderLabel) === youLabel);

      if (!sameSpeaker) {
        bubblesSinceLabel = 0;
        lastLabelTimestamp = segment.timestamp;
        result.push({ sameSpeaker: false, repeatLabel: false });
        continue;
      }

      bubblesSinceLabel += 1;
      const elapsedSec = elapsedSecondsBetween(lastLabelTimestamp, segment.timestamp);
      const repeatLabel =
        bubblesSinceLabel >= REPEAT_SPEAKER_LABEL_INTERVAL ||
        elapsedSec >= REPEAT_SPEAKER_LABEL_ELAPSED_SEC;

      if (repeatLabel) {
        bubblesSinceLabel = 0;
        lastLabelTimestamp = segment.timestamp;
      }

      result.push({ sameSpeaker: true, repeatLabel });
    }

    return result;
  }, [segments, rowMeta, youLabel, recorderLabel]);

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

  const micMutedStatus = isRecording && micMuted && (
    <span
      role="status"
      className="flex items-center gap-1 rounded-md bg-amber-surface px-1.5 py-0.5 text-xs text-amber"
    >
      <MicOff size={12} className="shrink-0 text-amber-solid" />
      {t("notes.editor.micMuted")}
    </span>
  );

  if (!hasContent) {
    return (
      <div className="h-full flex flex-col">
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-5">
          <p className="text-xs text-secondary/70 select-none">
            {t("notes.editor.conversationWillAppear")}
          </p>
          {micMutedStatus}
        </div>
      </div>
    );
  }

  const isAutoSpeakerCount = !userTouchedStepper && !(participants && participants.length > 0);

  const diarizationPercent =
    isDiarizing && typeof diarizationProgress?.percent === "number"
      ? Math.max(0, Math.min(100, Math.round(diarizationProgress.percent)))
      : null;

  const diarizationStageLabel = isDiarizing
    ? diarizationProgress?.resumed && diarizationProgress.stage === "queued"
      ? t("notes.speaker.pill.stageResuming")
      : t(
          (diarizationProgress?.stage && DIARIZATION_STAGE_KEYS[diarizationProgress.stage]) ||
            "notes.speaker.pill.finalizing"
        )
    : null;

  return (
    <div className="h-full flex flex-col">
      {(isRecording || isDiarizing) && (
        <div className={cn("shrink-0 px-4 pt-2 mb-1.5", contentClassName)}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 rounded-lg border border-default/70 bg-surface-primary/40 text-xs text-primary">
            <div className="flex items-center gap-1.5 min-w-0">
              {isDiarizing ? (
                <Loader2 size={12} className="animate-spin text-secondary shrink-0" />
              ) : (
                <Sparkles
                  size={12}
                  className={cn(
                    "shrink-0",
                    sessionDiarizationEnabled ? "text-brand-solid" : "text-secondary"
                  )}
                />
              )}
              <span className="truncate">
                {isDiarizing
                  ? diarizationStageLabel
                  : sessionDiarizationEnabled
                    ? t("notes.speaker.pill.identifying")
                    : t("notes.speaker.pill.notLabeled")}
              </span>
              {diarizationPercent !== null && (
                <span className="text-secondary tabular-nums shrink-0">{diarizationPercent}%</span>
              )}
            </div>
            {micMutedStatus}
            <div className="flex-1" />
            {diarizationPercent !== null && (
              <div
                role="progressbar"
                aria-valuenow={diarizationPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={diarizationStageLabel ?? undefined}
                className="h-1.5 w-20 sm:w-28 rounded-full bg-surface-tertiary overflow-hidden shrink-0"
              >
                <div
                  className="h-full rounded-full bg-brand-solid transition-[width] duration-200 ease-out"
                  style={{ width: `${diarizationPercent}%` }}
                />
              </div>
            )}
            {!isDiarizing && sessionDiarizationEnabled && (
              <div className="flex items-center gap-1.5">
                <span className="text-secondary">{t("notes.speaker.pill.speakersLabel")}</span>
                <div className="flex items-center gap-0.5 rounded-md border border-default bg-surface-primary/60">
                  <button
                    onClick={() => onSetSessionExpectedCount?.(sessionExpectedCount - 1)}
                    disabled={sessionExpectedCount <= 1}
                    className="px-1.5 py-0.5 rounded-s-md hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    aria-label={t("notes.speaker.pill.decAria")}
                  >
                    −
                  </button>
                  <span className="px-1.5 tabular-nums" aria-live="polite">
                    {isAutoSpeakerCount
                      ? t("notes.speaker.pill.autoCount")
                      : sessionExpectedCount === 1
                        ? t("notes.speaker.pill.justYou")
                        : sessionExpectedCount}
                  </span>
                  <button
                    onClick={() => onSetSessionExpectedCount?.(sessionExpectedCount + 1)}
                    disabled={sessionExpectedCount >= MAX_SPEAKER_COUNT}
                    className="px-1.5 py-0.5 rounded-e-md hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    aria-label={t("notes.speaker.pill.incAria")}
                  >
                    +
                  </button>
                </div>
              </div>
            )}
            {!isDiarizing && (
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => onSetSessionDiarizationEnabled?.(!sessionDiarizationEnabled)}
                  className="text-secondary hover:text-primary transition-colors focus-visible:outline-none focus-visible:underline"
                  aria-label={t("notes.speaker.pill.toggleAria")}
                >
                  {t("notes.speaker.pill.labelToggle")}
                </button>
                <div className="scale-75 -my-1">
                  <Toggle
                    checked={sessionDiarizationEnabled}
                    onChange={(next) => onSetSessionDiarizationEnabled?.(next)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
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
                    sameSpeaker={rowPresentation[i].sameSpeaker}
                    repeatLabel={rowPresentation[i].repeatLabel}
                    isFirst={i === 0}
                    isNewest={i === segments.length - 1}
                    colorIdx={isSystemSpeaker ? (colorByKey.get(key) ?? 0) : 0}
                    isSelected={selectedSegmentIds?.has(segment.id) ?? false}
                    activeName={activeName}
                    isNameFromMapping={isNameFromMapping}
                    matchedProfile={activeName ? profilesByName.get(activeName) : undefined}
                    speakerProfiles={speakerProfiles}
                    participants={participants}
                    onMapSpeaker={onMapSpeaker}
                    onConfirmSuggestion={onConfirmSuggestion}
                    onDismissSuggestion={onDismissSuggestion}
                    onAttachSpeakerEmail={onAttachSpeakerEmail}
                    onToggleSelect={onToggleSelect}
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
