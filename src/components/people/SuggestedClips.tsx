import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, UserXmark } from "../icons";
import { cn } from "../lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { SpeakerPicker } from "../notes/MeetingSpeakerControls";
import { VoicePlayer } from "./VoicePlayer";
import { formatDay } from "./peopleFormat";
import { formatClock, lineAudioSource } from "../../hooks/useLineAudio";
import { getSpeakerNumber } from "../../utils/speakerRoster";
import { isYouSpeakerName } from "../../utils/transcriptSpeakerState";
import type {
  PersonDetail,
  PersonSummary,
  VoiceSuggestion,
  VoiceSuggestionAnswer,
} from "../../types/people";

const PAGE_SIZE = 3;

interface SuggestedClipsProps {
  person: PersonDetail;
  people: PersonSummary[];
  onAnswer: (suggestion: VoiceSuggestion, answer: VoiceSuggestionAnswer) => Promise<void>;
}

export function SuggestedClips({ person, people, onAnswer }: SuggestedClipsProps) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(PAGE_SIZE);
  const suggestions = person.suggestions;
  const visible = suggestions.slice(0, shown);
  const remaining = suggestions.length - visible.length;
  const hint = person.isSelf
    ? t("people.suggestions.hintSelf")
    : person.clipCount > 0
      ? t("people.suggestions.hintKnown", { name: person.name })
      : t("people.suggestions.hintNoVoice", { name: person.name });

  return (
    <section
      className={cn(
        "rounded-lg border px-3.5 py-3",
        suggestions.length > 0
          ? "border-brand bg-brand-surface"
          : "border-default bg-surface-primary"
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-secondary">
          {t("people.suggestions.title")}
        </h3>
        {suggestions.length > 0 && (
          <span className="rounded-full bg-brand-solid px-2 py-0.5 text-[10px] font-medium text-on-solid">
            {t("people.suggestions.toReview", { count: suggestions.length })}
          </span>
        )}
      </div>
      {suggestions.length === 0 ? (
        <p className="mt-1.5 text-xs text-tertiary">{t("people.suggestions.empty")}</p>
      ) : (
        <>
          <p className="mt-1 mb-1.5 text-[11px] text-tertiary">{hint}</p>
          <ul>
            {visible.map((suggestion, index) => (
              <SuggestionRow
                key={suggestion.id}
                first={index === 0}
                person={person}
                people={people}
                suggestion={suggestion}
                onAnswer={onAnswer}
              />
            ))}
          </ul>
          {remaining > 0 && (
            <button
              type="button"
              onClick={() => setShown((value) => value + PAGE_SIZE)}
              className="mt-1 w-full border-t border-default pt-2 text-start text-xs text-brand hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus rounded-sm"
            >
              {t("people.suggestions.showMore", { count: Math.min(PAGE_SIZE, remaining) })}
              <span className="text-tertiary"> · {t("people.suggestions.leastCertainFirst")}</span>
            </button>
          )}
        </>
      )}
    </section>
  );
}

function SuggestionRow({
  first,
  person,
  people,
  suggestion,
  onAnswer,
}: {
  first: boolean;
  person: PersonDetail;
  people: PersonSummary[];
  suggestion: VoiceSuggestion;
  onAnswer: (suggestion: VoiceSuggestion, answer: VoiceSuggestionAnswer) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const youLabel = t("notes.speaker.you");
  const source = useMemo(
    () => lineAudioSource(suggestion.noteId, suggestion.line, null),
    [suggestion.noteId, suggestion.line]
  );

  const others = people.filter((entry) => entry.key !== person.key && !entry.isSelf);
  const speakerProfiles = others
    .filter((entry) => entry.profileId != null)
    .map((entry) => ({
      id: entry.profileId as number,
      display_name: entry.name,
      email: entry.email,
    }));
  const participants = others
    .filter((entry) => entry.profileId == null && entry.email)
    .map((entry) => ({ email: entry.email as string, displayName: entry.name }));
  const selfPerson = people.find((entry) => entry.isSelf);
  const pickerProfiles =
    !person.isSelf && selfPerson
      ? [
          ...speakerProfiles,
          {
            id: selfPerson.profileId ?? undefined,
            display_name: youLabel,
            email: selfPerson.email,
          },
        ]
      : speakerProfiles;

  const answer = async (value: VoiceSuggestionAnswer) => {
    setBusy(true);
    setPickerOpen(false);
    try {
      await onAnswer(suggestion, value);
    } finally {
      setBusy(false);
    }
  };

  const speakerLabel =
    suggestion.kind === "speaker" && suggestion.speakerId
      ? t("notes.speaker.label", { n: getSpeakerNumber(suggestion.speakerId) })
      : null;
  const meta = [
    suggestion.noteTitle || t("people.untitledMeeting"),
    formatDay(suggestion.noteDate, i18n.language),
    suggestion.kind === "speaker"
      ? t("people.suggestions.speakerLines", { count: suggestion.lineCount ?? 1 })
      : formatClock(suggestion.durationMs),
  ].filter(Boolean);

  return (
    <li
      className={cn(
        "flex flex-wrap items-center gap-x-2.5 gap-y-1.5 py-2",
        !first && "border-t border-default"
      )}
    >
      <VoicePlayer compact source={source} fallbackDurationMs={suggestion.durationMs} />
      <div className="min-w-0 flex-1 basis-48">
        <p dir="auto" className="text-sm text-primary">
          {speakerLabel ? `${speakerLabel}: ` : ""}“{suggestion.line.text}”
        </p>
        <p className="text-[11px] text-tertiary">
          {meta.join(" · ")}
          {suggestion.kind === "line" && suggestion.certainty != null && (
            <>
              {" · "}
              <span
                className={suggestion.certaintyLabel === "strong" ? "text-green" : "text-amber"}
              >
                {suggestion.certaintyLabel === "strong"
                  ? t("people.suggestions.strongMatch")
                  : t("people.suggestions.unsureMatch")}
              </span>
            </>
          )}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer("yes")}
          className="inline-flex items-center gap-1 rounded-md bg-brand-solid px-2.5 py-1 text-xs font-medium text-on-solid hover:opacity-90 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Check size={12} />
          <span dir="auto">
            {person.isSelf
              ? t("people.suggestions.itsMe")
              : t("people.suggestions.itsPerson", { name: person.name })}
          </span>
        </button>
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={busy}
              className="inline-flex items-center gap-1 rounded-md border border-default bg-surface-primary px-2.5 py-1 text-xs font-medium text-primary hover:bg-text-primary/5 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              {t("people.suggestions.someoneElse")}
              <ChevronDown size={12} />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-64 p-0">
            <button
              type="button"
              onClick={() => void answer("not")}
              className="flex w-full items-center gap-2 border-b border-default px-3 py-2 text-start text-xs text-primary hover:bg-text-primary/5 focus-visible:outline-none focus-visible:bg-text-primary/5"
            >
              <UserXmark size={13} className="shrink-0 text-secondary" />
              <span dir="auto">
                {person.isSelf
                  ? t("people.suggestions.notMe")
                  : t("people.suggestions.notPerson", { name: person.name })}
              </span>
            </button>
            <SpeakerPicker
              speakerProfiles={pickerProfiles}
              participants={participants}
              self={person.isSelf ? "exclude" : "offer"}
              onSelectName={(name, email, profileId) =>
                void answer(
                  isYouSpeakerName(name, youLabel)
                    ? { isSelf: true }
                    : { name, email: email ?? null, profileId: profileId ?? null }
                )
              }
              t={t}
            />
          </PopoverContent>
        </Popover>
      </div>
    </li>
  );
}
