import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, GitFork, Users, X } from "../icons";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../lib/utils";
import { isYouSpeakerName } from "../../utils/transcriptSpeakerState";
import {
  getSpeakerMergeTargets,
  isLikelyEmail,
  isSyntheticSpeakerId,
  nameFromEmail,
  SPEAKER_COLORS,
  SPEAKER_DOT_COLORS,
  type MeetingSpeakerRosterEntry,
  type SentenceSplitPoint,
  type SpeakerMergeTarget,
} from "../../utils/speakerRoster";

export type { SpeakerMergeTarget };

export interface SpeakerProfileLite {
  id?: number;
  display_name: string;
  email: string | null;
}

export interface SpeakerPickerContext {
  quote?: string;
  turnCount: number;
  firstTimestamp?: string | null;
}

export interface SpeakerPickerSuggestion {
  label: string;
  onConfirm: () => void;
  onDismiss: () => void;
}

export interface SpeakerPickerScopeControl {
  turnCount: number;
  onSelectSingle: (name: string, email?: string | null, profileId?: number) => void;
  onSelectSingleCluster?: (target: SpeakerMergeTarget) => void;
}

export interface SpeakerPickerProps {
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onSelectName: (name: string, email?: string | null, profileId?: number) => void;
  assignableSpeakers?: SpeakerMergeTarget[];
  onSelectCluster?: (target: SpeakerMergeTarget) => void;
  // "offer": a voice that may be the user's gets a "This is me" row, which the
  // user's own voice profile folds into. "exclude": a call's remote voice is
  // never the user, so it can't be named after them.
  self?: "offer" | "exclude";
  speakerContext?: SpeakerPickerContext;
  suggestion?: SpeakerPickerSuggestion;
  scopeControl?: SpeakerPickerScopeControl;
  mergeTargets?: SpeakerMergeTarget[];
  onMergeWith?: (target: SpeakerMergeTarget) => void;
  onRequestSplit?: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function SpeakerPicker({
  speakerProfiles,
  participants,
  onSelectName,
  assignableSpeakers,
  onSelectCluster,
  self,
  speakerContext,
  suggestion,
  scopeControl,
  mergeTargets,
  onMergeWith,
  onRequestSplit,
  t,
}: SpeakerPickerProps) {
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"all" | "single">("all");
  const [mergeExpanded, setMergeExpanded] = useState(false);
  const allScopeBtnRef = useRef<HTMLButtonElement>(null);
  const singleScopeBtnRef = useRef<HTMLButtonElement>(null);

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

  const activeClusterHandler =
    scope === "single" && scopeControl?.onSelectSingleCluster
      ? scopeControl.onSelectSingleCluster
      : !scopeControl
        ? onSelectCluster
        : undefined;
  const filteredAssignableSpeakers = activeClusterHandler
    ? (assignableSpeakers || []).filter(
        (target) => !search || target.displayName.toLowerCase().includes(lower)
      )
    : [];
  const exactAssignableSpeaker = trimmed
    ? filteredAssignableSpeakers.find((target) => target.displayName.toLowerCase() === trimmedLower)
    : undefined;

  const hasExactMatch =
    matchesSelf ||
    Boolean(exactAssignableSpeaker) ||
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

  const commitSelection = (name: string, email?: string | null, profileId?: number) => {
    if (scope === "single" && scopeControl) {
      scopeControl.onSelectSingle(name, email, profileId);
      return;
    }
    onSelectName(name, email, profileId);
  };

  const submitCreate = () => {
    if (!canCreate) return;
    if (inputIsEmail) {
      const email = trimmed.toLowerCase();
      commitSelection(nameFromEmail(email), email);
    } else {
      commitSelection(trimmed, null);
    }
    setSearch("");
  };

  const selectSelf = () =>
    commitSelection(
      selfProfile?.display_name ?? youLabel,
      selfProfile?.email ?? null,
      selfProfile?.id
    );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    if (showSelf && matchesSelf) {
      e.preventDefault();
      selectSelf();
    } else if (exactAssignableSpeaker && activeClusterHandler) {
      e.preventDefault();
      activeClusterHandler(exactAssignableSpeaker);
      setSearch("");
    } else if (canCreate) {
      e.preventDefault();
      submitCreate();
    }
  };

  const isEmpty =
    !showSelf &&
    !filteredAssignableSpeakers.length &&
    !filteredParticipants.length &&
    !filteredProfiles.length &&
    !canCreate;
  const canShowMerge =
    scope === "all" && !!onMergeWith && !!mergeTargets && mergeTargets.length > 0;

  return (
    <>
      {speakerContext && speakerContext.quote && (
        <div className="px-2.5 py-2 border-b border-default/70 bg-surface-secondary/40">
          <p dir="auto" className="text-[11px] italic text-primary/80 leading-snug line-clamp-2">
            &ldquo;{speakerContext.quote}&rdquo;
          </p>
          <div className="mt-1 flex items-center gap-1.5 text-[10px] text-secondary/75 tabular-nums">
            <span>{t("notes.speaker.turnCount", { count: speakerContext.turnCount })}</span>
            {speakerContext.firstTimestamp && (
              <>
                <span aria-hidden="true">·</span>
                <span>{t("notes.speaker.firstAt", { time: speakerContext.firstTimestamp })}</span>
              </>
            )}
          </div>
        </div>
      )}
      {suggestion && (
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-default/70 bg-amber-surface/35">
          <span className="text-[11px] text-primary/85 truncate">
            {t("notes.speaker.isThisPerson", { name: suggestion.label })}
          </span>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={suggestion.onConfirm}
              aria-label={t("notes.speaker.confirmSuggestion", { name: suggestion.label })}
              className="p-1 rounded text-secondary hover:text-green hover:bg-green-surface/60 active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
            >
              <Check size={12} />
            </button>
            <button
              type="button"
              onClick={suggestion.onDismiss}
              aria-label={t("notes.speaker.dismissSuggestion")}
              className="p-1 rounded text-secondary hover:text-red hover:bg-red-surface/60 active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}
      {scopeControl && scopeControl.turnCount > 1 && (
        <div className="p-1.5 border-b border-default/70">
          <div
            role="radiogroup"
            aria-label={t("notes.speaker.scopeAria")}
            onKeyDown={(e) => {
              if (
                e.key === "ArrowLeft" ||
                e.key === "ArrowRight" ||
                e.key === "ArrowUp" ||
                e.key === "ArrowDown"
              ) {
                e.preventDefault();
                const nextScope = scope === "all" ? "single" : "all";
                setScope(nextScope);
                (nextScope === "all" ? allScopeBtnRef : singleScopeBtnRef).current?.focus();
              }
            }}
            className="grid grid-cols-2 gap-0.5 rounded-md bg-surface-secondary/80 p-0.5 border border-default/50 text-[11px]"
          >
            <button
              ref={allScopeBtnRef}
              type="button"
              role="radio"
              aria-checked={scope === "all"}
              tabIndex={scope === "all" ? 0 : -1}
              onClick={() => setScope("all")}
              className={cn(
                "px-2 py-1 rounded-[4px] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus truncate tabular-nums",
                scope === "all"
                  ? "bg-surface-primary text-primary font-medium shadow-xs"
                  : "text-secondary hover:text-primary"
              )}
            >
              {t("notes.speaker.scopeAllTurns", { count: scopeControl.turnCount })}
            </button>
            <button
              ref={singleScopeBtnRef}
              type="button"
              role="radio"
              aria-checked={scope === "single"}
              tabIndex={scope === "single" ? 0 : -1}
              onClick={() => setScope("single")}
              className={cn(
                "px-2 py-1 rounded-[4px] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus truncate",
                scope === "single"
                  ? "bg-surface-primary text-primary font-medium shadow-xs"
                  : "text-secondary hover:text-primary"
              )}
            >
              {t("notes.speaker.scopeThisTurn")}
            </button>
          </div>
        </div>
      )}
      <div className="p-2 border-b border-default/70">
        <input
          dir="auto"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("notes.speaker.nameOrEmailPlaceholder")}
          className="w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none focus-visible:bg-surface-secondary/50 transition-colors"
          autoFocus
        />
      </div>
      <div className="max-h-56 overflow-y-auto">
        {showSelf && (
          <div className="p-1 border-b border-default/70">
            <button
              type="button"
              onClick={selectSelf}
              className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
            >
              <span dir="auto" className="truncate flex-1 text-start">
                {thisIsMe}
              </span>
            </button>
          </div>
        )}
        {filteredAssignableSpeakers.length > 0 && activeClusterHandler && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.rosterTitle")}
            </div>
            {filteredAssignableSpeakers.map((target) => (
              <button
                type="button"
                key={`${target.speakerId}:${target.displayName}`}
                onClick={() => activeClusterHandler(target)}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/80 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "w-1.5 h-1.5 rounded-full shrink-0",
                    SPEAKER_DOT_COLORS[target.colorIdx]
                  )}
                />
                <span className="inline-flex items-center min-w-0 flex-1">
                  <span dir="auto" className="truncate text-start">
                    {target.displayName}
                  </span>
                  {target.isSuggested && !target.isMapped && (
                    <span aria-hidden="true" className="text-amber font-semibold shrink-0">
                      ?
                    </span>
                  )}
                </span>
                <span className="text-[10px] text-secondary/70 tabular-nums shrink-0">
                  ({target.turnCount})
                </span>
              </button>
            ))}
          </div>
        )}
        {filteredParticipants.length > 0 && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.meetingAttendees")}
            </div>
            {filteredParticipants.map((p) => (
              <button
                type="button"
                key={p.email}
                onClick={() => commitSelection(p.displayName || nameFromEmail(p.email), p.email)}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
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
            {filteredProfiles.map((p) => (
              <button
                type="button"
                key={p.id ?? `name-${p.display_name}`}
                onClick={() => commitSelection(p.display_name, p.email, p.id)}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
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
              type="button"
              onClick={submitCreate}
              className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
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
      {(canShowMerge || onRequestSplit) && (
        <div className="p-1 border-t border-default/70 space-y-0.5">
          {canShowMerge && (
            <div>
              <button
                type="button"
                onClick={() => setMergeExpanded((v) => !v)}
                aria-expanded={mergeExpanded}
                className="flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md text-[11px] font-medium text-secondary hover:text-primary hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
              >
                <GitFork size={11} className="shrink-0" />
                <span className="flex-1 text-start">{t("notes.speaker.mergeWith")}</span>
                {mergeExpanded ? (
                  <ChevronDown size={11} className="shrink-0 text-secondary/70" />
                ) : (
                  <ChevronRight size={11} className="shrink-0 text-secondary/70 rtl:rotate-180" />
                )}
              </button>
              {mergeExpanded && (
                <div className="mt-0.5 ps-2 space-y-0.5 max-h-32 overflow-y-auto">
                  {mergeTargets.map((target) => (
                    <button
                      type="button"
                      key={`${target.speakerId}:${target.displayName}`}
                      onClick={() => onMergeWith(target)}
                      className="flex items-center gap-2 w-full px-2 py-1 rounded-md text-xs text-primary/80 hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "w-1.5 h-1.5 rounded-full shrink-0",
                          target.isSelf ? "bg-brand-solid" : SPEAKER_DOT_COLORS[target.colorIdx]
                        )}
                      />
                      <span className="inline-flex items-center min-w-0 flex-1">
                        <span dir="auto" className="truncate text-start">
                          {target.displayName}
                        </span>
                        {target.isSuggested && !target.isMapped && (
                          <span aria-hidden="true" className="text-amber font-semibold shrink-0">
                            ?
                          </span>
                        )}
                      </span>
                      <span className="text-[10px] text-secondary/70 tabular-nums shrink-0">
                        ({target.turnCount})
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {onRequestSplit && (
            <button
              type="button"
              onClick={onRequestSplit}
              className="flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md text-[11px] font-medium text-secondary hover:text-primary hover:bg-text-primary/5 active:bg-text-primary/10 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
            >
              <span className="flex-1 text-start">{t("notes.speaker.splitTurnAction")}</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

export interface InlineSplitTurnProps {
  text: string;
  selfSide: boolean;
  splitPoints: SentenceSplitPoint[];
  rosterEntries: MeetingSpeakerRosterEntry[];
  currentRosterKey?: string;
  currentSpeakerId?: string;
  onConfirmSplit: (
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
  onCancel: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function InlineSplitTurnEditor({
  text,
  selfSide,
  splitPoints,
  rosterEntries,
  currentRosterKey,
  currentSpeakerId,
  onConfirmSplit,
  onCancel,
  t,
}: InlineSplitTurnProps) {
  const [selectedPointIdx, setSelectedPointIdx] = useState(0);
  const candidateSpeakers = rosterEntries
    .filter(
      (entry) =>
        !isSyntheticSpeakerId(entry.speakerId) &&
        entry.key !== currentRosterKey &&
        (!currentSpeakerId ||
          (entry.speakerId !== currentSpeakerId && !entry.speakerIds.includes(currentSpeakerId)))
    )
    .sort((a, b) => Number(a.isSelf) - Number(b.isSelf));
  const [selectedSpeakerKey, setSelectedSpeakerKey] = useState<string>(
    candidateSpeakers[0]?.key ?? "__custom__"
  );
  const [customName, setCustomName] = useState("");

  const rootRef = useRef<HTMLDivElement>(null);
  // Keyboard focus starts inside the editor, so Escape cancels from the first key.
  useEffect(() => {
    const root = rootRef.current;
    if (root && !root.contains(document.activeElement)) root.focus();
  }, []);

  // The text or roster can change under an open editor (a sync pull or live rename).
  const pointIdx = Math.min(selectedPointIdx, splitPoints.length - 1);
  const activePoint = splitPoints[pointIdx];
  const effectiveSpeakerKey =
    selectedSpeakerKey === "__custom__"
      ? "__custom__"
      : candidateSpeakers.some((e) => e.key === selectedSpeakerKey)
        ? selectedSpeakerKey
        : (candidateSpeakers[0]?.key ?? "__custom__");
  const chosenEntry = candidateSpeakers.find((e) => e.key === effectiveSpeakerKey);
  const resolvedSecondName = chosenEntry ? chosenEntry.displayName : customName.trim();
  const canConfirm = Boolean(activePoint && resolvedSecondName);

  const trimmed = text.trim();
  const sentences: Array<{ text: string; splitIdx: number | null }> = [];
  let cursor = 0;
  for (let i = 0; i < splitPoints.length; i += 1) {
    const end = splitPoints[i].index;
    sentences.push({
      text: trimmed.slice(cursor, end).trim(),
      splitIdx: i === 0 ? null : i - 1,
    });
    cursor = end;
  }
  sentences.push({
    text: trimmed.slice(cursor).trim(),
    splitIdx: splitPoints.length - 1,
  });

  const handleConfirm = () => {
    if (!activePoint || !resolvedSecondName) return;
    onConfirmSplit(activePoint.index, {
      speakerId: chosenEntry?.speakerId,
      speakerName: resolvedSecondName,
      source: chosenEntry?.source,
      isMapped: chosenEntry ? chosenEntry.isMapped : true,
      suggestedName: chosenEntry && !chosenEntry.isMapped ? chosenEntry.suggestedName : undefined,
      suggestedProfileId:
        chosenEntry && !chosenEntry.isMapped ? chosenEntry.suggestedProfileId : undefined,
      recorderName: chosenEntry?.recorderName,
    });
  };

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={t("notes.speaker.splitTurnAction")}
      tabIndex={-1}
      className="space-y-2 outline-none"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div
        className={cn(
          "px-3 py-2 text-[13px] leading-relaxed rounded-lg border transition-colors",
          selfSide
            ? "bg-brand-solid/90 text-on-solid border-brand-solid"
            : "bg-surface-primary border-brand-solid/50 text-primary"
        )}
      >
        <p dir="auto" className="select-none">
          {sentences.map((sentence, idx) => {
            const isSecondHalf = idx > pointIdx;
            const isActiveCut = idx === pointIdx + 1;
            const clickableSplitIdx = sentence.splitIdx;
            const hasGap =
              idx > 0 && /\s/.test(trimmed[splitPoints[idx - 1]?.index ?? trimmed.length] ?? "");
            return (
              <span key={idx}>
                {idx > 0 && clickableSplitIdx !== null && (
                  <>
                    {hasGap && " "}
                    <button
                      type="button"
                      onClick={() => setSelectedPointIdx(clickableSplitIdx)}
                      aria-pressed={isActiveCut}
                      aria-label={t("notes.speaker.splitPointLabel", {
                        sentence: sentences[idx - 1].text,
                      })}
                      className={cn(
                        "inline-flex items-center justify-center align-middle mx-0.5 transition-colors cursor-pointer outline-none focus-visible:ring-1",
                        selfSide ? "focus-visible:ring-text-on-solid" : "focus-visible:ring-focus",
                        isActiveCut
                          ? cn(
                              "gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium",
                              selfSide
                                ? "bg-surface-primary text-primary shadow-xs"
                                : "bg-brand-solid text-on-solid"
                            )
                          : cn(
                              "w-3.5 h-4 rounded-sm text-[10px]",
                              selfSide
                                ? "text-on-solid/75 hover:text-on-solid hover:bg-state-scrim/30"
                                : "text-secondary/70 hover:text-brand-solid hover:bg-brand-solid/15"
                            )
                      )}
                    >
                      {isActiveCut ? (
                        <>
                          <GitFork size={9} aria-hidden="true" />
                          <span dir="auto" className="truncate max-w-28">
                            {resolvedSecondName || t("notes.speaker.splitSecondSpeaker")}
                          </span>
                        </>
                      ) : (
                        "|"
                      )}
                    </button>
                    {hasGap && " "}
                  </>
                )}
                {clickableSplitIdx !== null ? (
                  // A pointer shortcut for the "|" button before it, which the keyboard uses.
                  <span
                    onClick={() => setSelectedPointIdx(clickableSplitIdx)}
                    className={cn(
                      "rounded-sm px-0.5 -mx-0.5 cursor-pointer transition-colors",
                      isSecondHalf
                        ? selfSide
                          ? "bg-state-scrim/40 text-on-solid"
                          : "bg-brand-solid/12 text-primary"
                        : selfSide
                          ? "opacity-90 hover:bg-state-scrim/25"
                          : "text-primary/85 hover:bg-text-primary/5"
                    )}
                  >
                    {sentence.text}
                  </span>
                ) : (
                  <span className={selfSide ? "opacity-90" : "text-primary/85"}>
                    {sentence.text}
                  </span>
                )}
              </span>
            );
          })}
        </p>
      </div>

      <div className="rounded-lg border border-default/70 bg-surface-primary/95 p-2 space-y-2 shadow-sm">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-secondary">
            {t("notes.speaker.splitAssignSecondTo")}
          </span>
          {candidateSpeakers.map((entry) => (
            <button
              type="button"
              key={entry.key}
              aria-pressed={effectiveSpeakerKey === entry.key}
              onClick={() => setSelectedSpeakerKey(entry.key)}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] transition-colors cursor-pointer outline-none active:scale-[0.98] focus-visible:ring-1 focus-visible:ring-focus",
                effectiveSpeakerKey === entry.key
                  ? "border-brand-solid/60 bg-brand-solid/10 text-primary font-medium"
                  : "border-default/70 bg-surface-primary/60 text-secondary hover:text-primary hover:border-hover"
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "w-1.5 h-1.5 rounded-full shrink-0",
                  entry.isSelf ? "bg-brand-solid" : SPEAKER_DOT_COLORS[entry.colorIdx]
                )}
              />
              <span dir="auto">{entry.displayName}</span>
              {entry.isSuggested && !entry.isMapped && (
                <span aria-hidden="true" className="text-amber font-semibold">
                  ?
                </span>
              )}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={effectiveSpeakerKey === "__custom__"}
            onClick={() => setSelectedSpeakerKey("__custom__")}
            className={cn(
              "px-2 py-0.5 rounded-md border text-[11px] transition-colors cursor-pointer outline-none active:scale-[0.98] focus-visible:ring-1 focus-visible:ring-focus",
              effectiveSpeakerKey === "__custom__"
                ? "border-brand-solid/60 bg-brand-solid/10 text-primary font-medium"
                : "border-default/70 bg-surface-primary/60 text-secondary hover:text-primary hover:border-hover"
            )}
          >
            {t("notes.speaker.splitOtherSpeaker")}
          </button>
        </div>

        {effectiveSpeakerKey === "__custom__" && (
          <input
            dir="auto"
            value={customName}
            onChange={(e) => {
              setSelectedSpeakerKey("__custom__");
              setCustomName(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && canConfirm) {
                e.preventDefault();
                handleConfirm();
              }
            }}
            placeholder={t("notes.speaker.typeNamePlaceholder")}
            className="w-full px-2 py-1 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border border-default/70 hover:border-hover focus-visible:border-brand-solid focus-visible:ring-2 focus-visible:ring-brand-solid/10 transition-colors"
            autoFocus
          />
        )}

        <div className="flex justify-end gap-1">
          <button
            type="button"
            onClick={onCancel}
            className="px-2 py-1 rounded-md text-[11px] text-secondary hover:text-primary hover:bg-text-primary/5 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
          >
            {t("notes.speaker.cancel")}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!canConfirm}
            className={cn(
              "px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus",
              "bg-brand-solid text-on-solid hover:bg-brand-solid/90 active:scale-[0.98]",
              "disabled:bg-surface-secondary disabled:text-secondary/45 disabled:pointer-events-none"
            )}
          >
            {t("notes.speaker.splitConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}

interface RosterChipProps {
  entry: MeetingSpeakerRosterEntry;
  allEntries: MeetingSpeakerRosterEntry[];
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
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
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function RosterChip({
  entry,
  allEntries,
  speakerProfiles,
  participants,
  isRecording,
  onMapSpeaker,
  onRenameRosterEntry,
  onConfirmSuggestion,
  onDismissSuggestion,
  onMergeSpeakers,
  onMergeRosterEntry,
  t,
}: RosterChipProps) {
  const [open, setOpen] = useState(false);

  const selfMode: "offer" | "exclude" | undefined =
    entry.source === "system"
      ? "exclude"
      : !entry.isSelf && entry.speakerId !== "you"
        ? "offer"
        : undefined;

  const mergeTargets: SpeakerMergeTarget[] =
    !isRecording && (onMergeRosterEntry || onMergeSpeakers)
      ? getSpeakerMergeTargets(allEntries, entry.speakerId, entry.source, {
          sourceKey: entry.key,
          isSelfSpeaker: entry.isSelf,
        })
      : [];

  const realSpeakerIds = (
    entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
  ).filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
  const isNonInteractive = Boolean(isRecording && realSpeakerIds.length === 0);

  const chipContent = (
    <>
      {!entry.isSelf && (
        <span
          aria-hidden="true"
          className={cn("w-1.5 h-1.5 rounded-full shrink-0", SPEAKER_DOT_COLORS[entry.colorIdx])}
        />
      )}
      <span dir="auto" className="truncate max-w-28">
        {entry.displayName}
      </span>
      {entry.isSuggested && (
        <span aria-hidden="true" className="text-amber font-semibold -ms-0.5">
          ?
        </span>
      )}
      <span className="text-[10px] text-secondary/75 tabular-nums">({entry.turnCount})</span>
    </>
  );

  if (isNonInteractive) {
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium cursor-default",
          entry.isSelf
            ? "border border-brand-solid/30 bg-brand-solid/8 text-primary"
            : entry.isSuggested
              ? "border border-dashed border-amber-solid/50 bg-amber-surface/45 text-primary"
              : entry.isMapped
                ? cn(
                    "border border-default/70 bg-surface-primary/80",
                    SPEAKER_COLORS[entry.colorIdx]
                  )
                : cn(
                    "border border-dashed border-default/80 bg-surface-primary/60",
                    SPEAKER_COLORS[entry.colorIdx]
                  )
        )}
      >
        {chipContent}
      </span>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium outline-none cursor-pointer",
            "transition-colors duration-150 active:scale-[0.98] focus-visible:ring-1 focus-visible:ring-focus",
            entry.isSelf
              ? "border border-brand-solid/30 bg-brand-solid/8 text-primary hover:bg-brand-solid/12"
              : entry.isSuggested
                ? "border border-dashed border-amber-solid/50 bg-amber-surface/45 text-primary hover:bg-amber-surface/70"
                : entry.isMapped
                  ? cn(
                      "border border-default/70 bg-surface-primary/80 hover:bg-state-hover hover:border-hover",
                      SPEAKER_COLORS[entry.colorIdx]
                    )
                  : cn(
                      "border border-dashed border-default/80 bg-surface-primary/60 hover:bg-state-hover hover:border-hover",
                      SPEAKER_COLORS[entry.colorIdx]
                    )
          )}
        >
          {chipContent}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <SpeakerPicker
          speakerProfiles={speakerProfiles}
          participants={participants}
          self={selfMode}
          speakerContext={{
            quote: entry.representativeQuote,
            turnCount: entry.turnCount,
            firstTimestamp: entry.formattedFirstTimestamp,
          }}
          suggestion={
            entry.isSuggested && entry.suggestedName && entry.suggestedProfileId != null
              ? {
                  label: entry.displayName,
                  onConfirm: () => {
                    const ids = (
                      entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
                    ).filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
                    for (const id of ids) {
                      onConfirmSuggestion?.(
                        id,
                        entry.suggestedName!,
                        entry.suggestedProfileId!,
                        entry.recorderName
                      );
                    }
                    setOpen(false);
                  },
                  onDismiss: () => {
                    const ids = (
                      entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
                    ).filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
                    for (const id of ids) {
                      onDismissSuggestion?.(id);
                    }
                    setOpen(false);
                  },
                }
              : undefined
          }
          mergeTargets={mergeTargets}
          onMergeWith={
            onMergeRosterEntry || onMergeSpeakers
              ? (target) => {
                  if (onMergeRosterEntry) {
                    onMergeRosterEntry(entry, target);
                  } else if (onMergeSpeakers) {
                    const ids = (
                      entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
                    ).filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
                    for (const id of ids) {
                      if (id !== target.speakerId) {
                        onMergeSpeakers(id, target);
                      }
                    }
                  }
                  setOpen(false);
                }
              : undefined
          }
          onSelectName={(name, email, profileId) => {
            if (onRenameRosterEntry) {
              onRenameRosterEntry(entry, name, email, profileId);
            } else {
              const idsToMap = (
                entry.speakerIds.length > 0 ? entry.speakerIds : [entry.speakerId]
              ).filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
              for (const id of idsToMap) {
                if (entry.recorderName) {
                  onMapSpeaker?.(id, name, email, profileId, entry.recorderName);
                } else {
                  onMapSpeaker?.(id, name, email, profileId);
                }
              }
            }
            setOpen(false);
          }}
          t={t}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface MeetingSpeakerRosterBarProps {
  entries: MeetingSpeakerRosterEntry[];
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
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
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  contentClassName?: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function MeetingSpeakerRosterBar({
  entries,
  speakerProfiles,
  participants,
  isRecording,
  onMapSpeaker,
  onRenameRosterEntry,
  onConfirmSuggestion,
  onDismissSuggestion,
  onMergeSpeakers,
  onMergeRosterEntry,
  contentClassName,
  t,
}: MeetingSpeakerRosterBarProps) {
  const [collapsed, setCollapsed] = useState(false);

  if (entries.length === 0) return null;

  const unmappedCount = entries.filter((e) => !e.isSelf && !e.isMapped).length;

  return (
    <div className={cn("shrink-0 px-4 pt-1.5 pb-0.5", contentClassName)}>
      <div className="rounded-lg border border-default/65 bg-surface-primary/45 px-2.5 py-1">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            aria-expanded={!collapsed}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-secondary hover:text-primary active:scale-[0.98] transition-colors cursor-pointer shrink-0 outline-none rounded-sm focus-visible:ring-1 focus-visible:ring-focus"
          >
            <Users size={11} className="shrink-0" />
            <span>{t("notes.speaker.rosterTitle")}</span>
            {collapsed && (
              <span className="text-[10px] text-secondary/75 tabular-nums">({entries.length})</span>
            )}
            {collapsed && unmappedCount > 0 && (
              <span className="text-[10px] text-amber tabular-nums">
                · {t("notes.speaker.unmappedCount", { count: unmappedCount })}
              </span>
            )}
            {collapsed ? (
              <ChevronRight size={11} className="shrink-0 text-secondary/70 rtl:rotate-180" />
            ) : (
              <ChevronDown size={11} className="shrink-0 text-secondary/70" />
            )}
          </button>
          {!collapsed && (
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              {entries.map((entry) => (
                <RosterChip
                  key={entry.key}
                  entry={entry}
                  allEntries={entries}
                  speakerProfiles={speakerProfiles}
                  participants={participants}
                  isRecording={isRecording}
                  onMapSpeaker={onMapSpeaker}
                  onRenameRosterEntry={onRenameRosterEntry}
                  onConfirmSuggestion={onConfirmSuggestion}
                  onDismissSuggestion={onDismissSuggestion}
                  onMergeSpeakers={onMergeSpeakers}
                  onMergeRosterEntry={onMergeRosterEntry}
                  t={t}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
