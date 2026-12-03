import { useMemo, useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { FilePen, FilePlus } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import { APPROVAL_CARD_CLASS } from "./ApprovalCard";
import {
  declineNoteApproval,
  saveNoteApproval,
  type NoteApprovalAudience,
  type NoteApprovalEntry,
  type NoteFieldChange,
} from "../../stores/noteApprovalStore";
import type { NoteCardRecord } from "../../services/tools/noteApproval";
import { foldUnchanged, lineDiff } from "../../utils/lineDiff";
import { revealHiddenCharacters } from "../../utils/revealHiddenCharacters";

// Text the card asks the user to approve wraps and never hides a character: every invisible or
// reordering one shows by its code point, so what Save writes is what the card shows.
const PREVIEW_CLASS =
  "mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-background px-2.5 py-2 text-[12px] leading-relaxed text-foreground/85";

const shown = (text: string): string => revealHiddenCharacters(text);

function headerText(
  kind: "create" | "update",
  title: string,
  audience: NoteApprovalAudience,
  t: TFunction
): string {
  if (kind === "create") {
    return t("agentMode.noteApproval.createHeader", {
      title: shown(title),
      space: audience.kind === "team" ? shown(audience.spaceName) : "",
    });
  }
  return t("agentMode.noteApproval.updateHeader", { title: shown(title) });
}

function audienceText(audience: NoteApprovalAudience, t: TFunction): string {
  if (audience.kind === "team") {
    return t("agentMode.noteApproval.audienceTeam", { space: shown(audience.spaceName) });
  }
  return t(
    audience.kind === "shared"
      ? "agentMode.noteApproval.audienceShared"
      : "agentMode.noteApproval.audienceUnknown"
  );
}

function CardHeader({
  kind,
  title,
  audience,
}: {
  kind: "create" | "update";
  title: string;
  audience: NoteApprovalAudience;
}): ReactElement {
  const { t } = useTranslation();
  const Icon = kind === "create" ? FilePlus : FilePen;
  return (
    <div className="flex items-start gap-2.5">
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/5 text-primary dark:bg-primary/10">
        <Icon size={14} />
      </div>
      <div className="min-w-0">
        <p className="break-words font-medium text-foreground" dir="auto">
          {headerText(kind, title, audience, t)}
        </p>
        <p className="break-words text-xs text-muted-foreground" dir="auto">
          {audienceText(audience, t)}
        </p>
      </div>
    </div>
  );
}

const FIELD_LABELS: Record<NoteFieldChange["field"], string> = {
  title: "agentMode.noteApproval.fields.title",
  content: "agentMode.noteApproval.fields.content",
  summary: "agentMode.noteApproval.fields.summary",
  folder: "agentMode.noteApproval.fields.folder",
};

// A changed field's lines, before and after; unchanged runs fold to a count and the part
// scrolls past a fixed height, so a one-line edit of a long note stays short.
function ChangedField({ change }: { change: NoteFieldChange }): ReactElement {
  const { t } = useTranslation();
  const lines = useMemo(
    () => foldUnchanged(lineDiff(shown(change.before), shown(change.after))),
    [change.before, change.after]
  );
  return (
    <div
      data-note-change={change.field}
      className="mt-1.5 max-h-72 overflow-auto rounded-md border border-border/70 bg-background text-[12px] leading-5"
    >
      <div className="sticky top-0 border-b border-border/60 bg-background px-2.5 py-1 text-muted-foreground/80">
        {t(FIELD_LABELS[change.field])}
      </div>
      {change.after === "" && change.before !== "" && (
        <p className="px-2.5 text-muted-foreground">{t("agentMode.noteApproval.cleared")}</p>
      )}
      {lines.map((line, index) =>
        line.kind === "fold" ? (
          <div key={index} data-diff="fold" className="px-2.5 text-muted-foreground/70">
            {t("agentMode.noteApproval.unchangedLines", { count: line.count })}
          </div>
        ) : (
          <div
            key={index}
            data-diff={line.kind}
            className={cn(
              "flex gap-2 px-2.5",
              line.kind === "+" && "bg-success/10 text-success",
              line.kind === "-" &&
                "bg-destructive/10 text-destructive line-through decoration-destructive/40",
              line.kind === " " && "text-muted-foreground"
            )}
          >
            <span aria-hidden="true" className="w-2 shrink-0 select-none">
              {line.kind === " " ? "" : line.kind}
            </span>
            {line.kind !== " " && (
              <span className="sr-only">
                {t(
                  line.kind === "+"
                    ? "agentMode.noteApproval.added"
                    : "agentMode.noteApproval.removed"
                )}
              </span>
            )}
            <span className="min-w-0 whitespace-pre-wrap break-words" dir="auto">
              {line.text}
            </span>
          </div>
        )
      )}
    </div>
  );
}

function CreateBody({ entry }: { entry: Extract<NoteApprovalEntry, { kind: "create" }> }) {
  const { t } = useTranslation();
  return (
    <>
      {entry.folder && (
        <p className="mt-2 break-words text-xs text-muted-foreground" dir="auto">
          {t(
            entry.folder.isNew
              ? "agentMode.noteApproval.newFolder"
              : "agentMode.noteApproval.folder",
            { folder: shown(entry.folder.label) }
          )}
        </p>
      )}
      <pre dir="auto" data-note-content className={cn(PREVIEW_CLASS, "font-sans")}>
        {entry.content ? shown(entry.content) : t("agentMode.noteApproval.empty")}
      </pre>
    </>
  );
}

function UpdateBody({ entry }: { entry: Extract<NoteApprovalEntry, { kind: "update" }> }) {
  const { t } = useTranslation();
  if (entry.changes.length === 0) {
    return (
      <p className="mt-2 text-xs text-muted-foreground">{t("agentMode.noteApproval.noChanges")}</p>
    );
  }
  return (
    <div className="mt-1">
      {entry.changes.map((change) => (
        <ChangedField key={change.field} change={change} />
      ))}
      {entry.newFolder && (
        <p className="mt-1.5 text-xs text-muted-foreground">
          {t("agentMode.noteApproval.createsFolder")}
        </p>
      )}
    </div>
  );
}

function OutcomeText({
  kind,
  state,
  audience,
}: {
  kind: "create" | "update";
  state: NoteApprovalEntry["state"] | NoteCardRecord["status"];
  audience: NoteApprovalAudience;
}): ReactElement | null {
  const { t } = useTranslation();
  switch (state) {
    case "saving":
      return <p className="mt-2 text-muted-foreground">{t("agentMode.noteApproval.saving")}</p>;
    case "saved":
      return (
        <p className="mt-2 text-foreground">
          {kind === "create" && audience.kind === "team"
            ? t("agentMode.noteApproval.created", { space: shown(audience.spaceName) })
            : t("agentMode.noteApproval.saved")}
        </p>
      );
    case "declined":
      return (
        <p className="mt-2 text-muted-foreground">
          {t(
            kind === "create"
              ? "agentMode.noteApproval.declinedCreate"
              : "agentMode.noteApproval.declinedUpdate"
          )}
        </p>
      );
    case "outdated":
      return <p className="mt-2 text-muted-foreground">{t("agentMode.noteApproval.outdated")}</p>;
    case "failed":
      return <p className="mt-2 text-destructive">{t("agentMode.noteApproval.failed")}</p>;
    case "not_saved":
      return <p className="mt-2 text-muted-foreground">{t("agentMode.noteApproval.notSaved")}</p>;
    default:
      return null;
  }
}

function FolderReceipt({ folder }: { folder: string }) {
  const { t } = useTranslation();
  return (
    <p className="break-words text-muted-foreground" dir="auto">
      {t("agentMode.noteApproval.folderCreated", { folder: shown(folder) })}
    </p>
  );
}

/** Asks before the assistant writes a note other people read; nothing is written before Save. */
export function NoteApprovalCard({
  entry,
  createdFolder,
}: {
  entry: NoteApprovalEntry;
  createdFolder?: string;
}): ReactElement {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      data-approval-card={entry.key}
      data-note-approval={entry.kind}
      data-state={entry.state}
      className={APPROVAL_CARD_CLASS}
    >
      <CardHeader kind={entry.kind} title={entry.title} audience={entry.audience} />
      {entry.kind === "create" ? <CreateBody entry={entry} /> : <UpdateBody entry={entry} />}

      {/* One live region for every outcome, rendered from the start so a screen reader
          announces each change. */}
      <div role="status" aria-live="polite" className="text-xs">
        <OutcomeText kind={entry.kind} state={entry.state} audience={entry.audience} />
        {createdFolder && <FolderReceipt folder={createdFolder} />}
      </div>

      {entry.state === "pending" && (
        <div className="mt-2 flex gap-2">
          <Button
            size="sm"
            onClick={() => {
              // The button goes away; the card keeps focus, so keyboard users land on the result.
              cardRef.current?.focus();
              void saveNoteApproval(entry.key);
            }}
          >
            {t(
              entry.kind === "create"
                ? "agentMode.noteApproval.create"
                : "agentMode.noteApproval.save"
            )}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              cardRef.current?.focus();
              declineNoteApproval(entry.key);
            }}
          >
            {t("common.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * A note card in a reopened chat. The live card lived in this window's memory, so this one is
 * rebuilt from the call's saved outcome: where the note went and what came of it.
 */
export function NoteCardSummary({ record }: { record: NoteCardRecord }): ReactElement {
  const audience: NoteApprovalAudience =
    record.audience === "team"
      ? { kind: "team", spaceName: record.spaceName ?? "" }
      : { kind: record.audience };
  return (
    <div
      data-note-card-record={record.kind}
      data-state={record.status}
      className={APPROVAL_CARD_CLASS}
    >
      <CardHeader kind={record.kind} title={record.title} audience={audience} />
      <div role="status" aria-live="polite" className="text-xs">
        <OutcomeText kind={record.kind} state={record.status} audience={audience} />
        {record.createdFolder && <FolderReceipt folder={record.createdFolder} />}
      </div>
    </div>
  );
}
