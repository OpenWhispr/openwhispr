import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MoreHorizontal, Trash2, Users } from "../icons";
import { cn } from "../lib/utils";
import { ConfirmDialog } from "../ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { SuggestedClips } from "./SuggestedClips";
import { VoiceClipList } from "./VoiceClipList";
import { daysUntil, formatDay } from "./peopleFormat";
import type {
  PersonDetail as PersonDetailData,
  PersonMeeting,
  PersonSummary,
  VoiceSuggestion,
  VoiceSuggestionAnswer,
} from "../../types/people";

interface PersonDetailProps {
  person: PersonDetailData;
  people: PersonSummary[];
  onAnswer: (suggestion: VoiceSuggestion, answer: VoiceSuggestionAnswer) => Promise<void>;
  onRemoveClip: (clipId: number) => void;
  onDelete: () => void;
  onMerge: (intoKey: string) => void;
  onOpenNote: (meeting: PersonMeeting) => void;
}

export function PersonDetail({
  person,
  people,
  onAnswer,
  onRemoveClip,
  onDelete,
  onMerge,
  onOpenNote,
}: PersonDetailProps) {
  const { t, i18n } = useTranslation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const displayName = person.isSelf ? t("notes.speaker.you") : person.name;
  const subtitle = [
    person.email,
    t("people.meetingCount", { count: person.meetingCount }),
    person.lastMetAt
      ? t("people.lastMet", { date: formatDay(person.lastMetAt, i18n.language) })
      : null,
  ].filter(Boolean);
  const mergeTargets = people.filter(
    (entry) => entry.key !== person.key && entry.profileId != null
  );
  const canMerge = person.profileId != null && !person.isSelf && mergeTargets.length > 0;
  const canDelete = person.profileId != null && !person.isSelf;

  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-5">
      <div className="mb-4 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 dir="auto" className="truncate text-2xl font-semibold text-primary">
            {displayName}
          </h2>
          <p className="mt-0.5 truncate text-sm text-secondary">{subtitle.join(" · ")}</p>
        </div>
        {(canMerge || canDelete) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("people.actions.more")}
                title={t("people.actions.more")}
                className="rounded-md p-1.5 text-secondary hover:bg-text-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
              >
                <MoreHorizontal size={16} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {canMerge && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className="gap-2 text-xs">
                    <Users size={13} />
                    {t("people.actions.samePersonAs")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
                    {mergeTargets.map((target) => (
                      <DropdownMenuItem
                        key={target.key}
                        className="text-xs"
                        onSelect={() => onMerge(target.key)}
                      >
                        <span dir="auto" className="truncate">
                          {target.isSelf ? t("notes.speaker.you") : target.name}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {canMerge && canDelete && <DropdownMenuSeparator />}
              {canDelete && (
                <DropdownMenuItem
                  className="gap-2 text-xs text-red focus:text-red"
                  onSelect={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} />
                  {t("people.actions.delete")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <VoiceCard person={person} />
        <MeetingsCard meetings={person.meetings} onOpenNote={onOpenNote} />
        <VoiceClipList clips={person.clips} onRemove={onRemoveClip} />
        <SuggestedClips person={person} people={people} onAnswer={onAnswer} />
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t("people.delete.title", { name: person.name })}
        description={t("people.delete.description")}
        confirmText={t("people.delete.confirm")}
        variant="destructive"
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete();
        }}
      />
    </div>
  );
}

function VoiceCard({ person }: { person: PersonDetailData }) {
  const { t } = useTranslation();
  const state = person.state;
  const pill =
    state === "confident"
      ? person.isSelf
        ? t("people.voice.confidentSelf")
        : t("people.voice.confident", { name: person.name })
      : state === "learning"
        ? person.isSelf
          ? t("people.voice.learningSelf")
          : t("people.voice.learning", { name: person.name })
        : t("people.voice.none");

  return (
    <section className="rounded-lg border border-default bg-surface-primary px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-secondary">
          {t("people.voice.title")}
        </h3>
        <span
          className={cn(
            "rounded-full px-2 py-0.5 text-[11px] whitespace-nowrap",
            state === "confident" && "bg-green-surface text-green",
            state === "learning" && "bg-amber-surface text-amber",
            state === "none" && "bg-text-primary/5 text-tertiary"
          )}
        >
          {pill}
        </span>
      </div>
      {state === "none" ? (
        <p className="mt-1.5 text-xs text-tertiary">
          {person.isSelf
            ? t("people.voice.startSelf")
            : t("people.voice.start", { name: person.name })}
        </p>
      ) : (
        <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
          <Stat value={String(person.clipCount)} label={t("people.voice.clipsLabel")} />
          <Stat value={String(person.clipMeetings)} label={t("people.voice.clipMeetingsLabel")} />
          {person.review && person.review.lines > 0 ? (
            <Stat
              value={t("people.voice.reviewValue", {
                right: person.review.right,
                total: person.review.lines,
              })}
              label={t("people.voice.reviewLabel", { count: person.review.meetings })}
            />
          ) : (
            <Stat value="—" label={t("people.voice.noReviews")} />
          )}
        </dl>
      )}
    </section>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <dd className="text-lg font-semibold text-primary tabular-nums">{value}</dd>
      <dt className="text-[11px] text-tertiary">{label}</dt>
    </div>
  );
}

function MeetingsCard({
  meetings,
  onOpenNote,
}: {
  meetings: PersonMeeting[];
  onOpenNote: (meeting: PersonMeeting) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <section className="rounded-lg border border-default bg-surface-primary px-3.5 py-3">
      <h3 className="text-xs font-medium uppercase tracking-wide text-secondary">
        {t("people.meetings.title")}
      </h3>
      {meetings.length === 0 ? (
        <p className="mt-1.5 text-xs text-tertiary">{t("people.meetings.empty")}</p>
      ) : (
        <ul className="mt-1">
          {meetings.map((meeting, index) => {
            const days = daysUntil(meeting.recordingExpiresAt);
            const kept =
              days == null
                ? null
                : days <= 0
                  ? t("people.meetings.recordingDeleted")
                  : t("people.meetings.recordingKept", { count: days });
            const meta = [
              formatDay(meeting.date, i18n.language),
              meeting.spoke ? t("people.meetings.spoke") : t("people.meetings.invitedOnly"),
              kept,
            ].filter(Boolean);
            return (
              <li key={meeting.noteId} className={cn(index > 0 && "border-t border-default")}>
                <button
                  type="button"
                  onClick={() => onOpenNote(meeting)}
                  className="flex w-full items-baseline justify-between gap-3 rounded-sm py-1.5 text-start hover:bg-text-primary/3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
                >
                  <span dir="auto" className="min-w-0 truncate text-sm text-primary">
                    {meeting.title || t("people.untitledMeeting")}
                  </span>
                  <span className="shrink-0 text-[11px] text-tertiary">{meta.join(" · ")}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
