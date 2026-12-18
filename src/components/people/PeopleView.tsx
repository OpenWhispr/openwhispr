import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Search, Users } from "../icons";
import { cn } from "../lib/utils";
import PersonAvatar from "../ui/PersonAvatar";
import { useToast } from "../ui/useToast";
import { PersonDetail } from "./PersonDetail";
import { groupPeople, usePeople } from "./usePeople";
import type {
  PersonMeeting,
  PersonSummary,
  VoiceSuggestion,
  VoiceSuggestionAnswer,
} from "../../types/people";

interface PeopleViewProps {
  onOpenNote: (noteId: number, folderId: number | null, spaceId?: number | null) => void;
}

export default function PeopleView({ onOpenNote }: PeopleViewProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { people, loading, selectedKey, detail, select, followPerson } = usePeople();
  const [query, setQuery] = useState("");
  const groups = useMemo(() => groupPeople(people, query), [people, query]);

  const fail = (error?: string) =>
    toast({
      title: t("people.errors.title"),
      description:
        error === "recording" ? t("people.errors.recording") : t("people.errors.generic"),
      variant: "destructive",
    });

  const handleAnswer = async (suggestion: VoiceSuggestion, answer: VoiceSuggestionAnswer) => {
    if (!detail) return;
    const result = await window.electronAPI?.peopleAnswerSuggestion?.({
      key: detail.key,
      suggestion,
      answer,
    });
    if (!result?.success) {
      fail(result?.error);
      return;
    }
    if (answer === "yes") followPerson(result.profileId);
  };

  const handleRemoveClip = async (clipId: number) => {
    const result = await window.electronAPI?.peopleRemoveClip?.(clipId);
    if (!result?.success) fail(result?.error);
    else toast({ title: t("people.clips.removed") });
  };

  const handleDelete = async () => {
    if (!detail) return;
    const result = await window.electronAPI?.peopleDelete?.(detail.key);
    if (!result?.success) fail(result?.error);
  };

  const handleMerge = async (intoKey: string) => {
    if (!detail) return;
    const result = await window.electronAPI?.peopleMerge?.(detail.key, intoKey);
    if (!result?.success) fail(result?.error);
    else select(intoKey);
  };

  const handleOpenNote = (meeting: PersonMeeting) =>
    onOpenNote(meeting.noteId, meeting.folderId, meeting.spaceId);

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-60 min-w-52 shrink-0 flex-col border-e border-default">
        <div className="shrink-0 px-3 pt-3 pb-2">
          <label className="flex items-center gap-2 rounded-md border border-default bg-surface-primary px-2 py-1.5 focus-within:ring-1 focus-within:ring-focus">
            <Search size={14} className="shrink-0 text-tertiary" />
            <input
              type="search"
              dir="auto"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("people.search")}
              aria-label={t("people.search")}
              className="input-inline min-w-0 flex-1 bg-transparent text-sm text-primary placeholder:text-tertiary outline-none"
            />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {loading ? (
            <div className="flex justify-center py-6">
              <Loader2 size={16} className="animate-spin text-tertiary" />
            </div>
          ) : (
            <>
              {groups.self && (
                <PersonRow
                  person={groups.self}
                  active={selectedKey === groups.self.key}
                  onSelect={select}
                />
              )}
              <PersonGroup
                title={t("people.groups.known")}
                people={groups.known}
                selectedKey={selectedKey}
                onSelect={select}
              />
              <PersonGroup
                title={t("people.groups.noVoice")}
                people={groups.noVoice}
                selectedKey={selectedKey}
                onSelect={select}
              />
              {query &&
                !groups.self &&
                groups.known.length === 0 &&
                groups.noVoice.length === 0 && (
                  <p className="px-2 py-4 text-xs text-tertiary">{t("people.noMatches")}</p>
                )}
            </>
          )}
        </div>
      </div>
      <div className="min-w-80 flex-1 overflow-y-auto">
        {detail ? (
          <PersonDetail
            person={detail}
            people={people}
            onAnswer={handleAnswer}
            onRemoveClip={(clipId) => void handleRemoveClip(clipId)}
            onDelete={() => void handleDelete()}
            onMerge={(intoKey) => void handleMerge(intoKey)}
            onOpenNote={handleOpenNote}
          />
        ) : (
          !loading && (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <Users size={28} className="text-tertiary" />
              <p className="text-sm font-medium text-primary">{t("people.empty.title")}</p>
              <p className="max-w-sm text-xs text-secondary">{t("people.empty.description")}</p>
            </div>
          )
        )}
      </div>
    </div>
  );
}

function PersonGroup({
  title,
  people,
  selectedKey,
  onSelect,
}: {
  title: string;
  people: PersonSummary[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  if (people.length === 0) return null;
  return (
    <div className="mt-3">
      <h3 className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wide text-tertiary">
        {title}
      </h3>
      {people.map((person) => (
        <PersonRow
          key={person.key}
          person={person}
          active={selectedKey === person.key}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

function PersonRow({
  person,
  active,
  onSelect,
}: {
  person: PersonSummary;
  active: boolean;
  onSelect: (key: string) => void;
}) {
  const { t } = useTranslation();
  const name = person.isSelf ? t("notes.speaker.you") : person.name;
  const subtitle = person.isSelf
    ? t("people.row.yourVoice")
    : person.state === "none"
      ? t("people.row.invitedTo", { count: person.meetingCount })
      : t("people.meetingCount", { count: person.meetingCount });
  return (
    <button
      type="button"
      onClick={() => onSelect(person.key)}
      aria-current={active ? "true" : undefined}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-start transition-colors",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus",
        active ? "bg-brand-solid/8 dark:bg-brand-solid/10" : "hover:bg-text-primary/4"
      )}
    >
      <PersonAvatar
        email={person.email}
        displayName={name}
        size={28}
        className={cn(person.state === "none" && !person.isSelf && "opacity-60")}
      />
      <span className="min-w-0 flex-1">
        <span dir="auto" className="block truncate text-sm text-primary">
          {name}
        </span>
        <span className="block truncate text-[11px] text-tertiary">{subtitle}</span>
      </span>
      {person.suggestionCount > 0 && (
        <span
          className="shrink-0 rounded-full bg-brand-solid px-1.5 text-[10px] font-medium text-on-solid tabular-nums"
          aria-label={t("people.row.waiting", { count: person.suggestionCount })}
          title={t("people.row.waiting", { count: person.suggestionCount })}
        >
          {person.suggestionCount}
        </span>
      )}
    </button>
  );
}
