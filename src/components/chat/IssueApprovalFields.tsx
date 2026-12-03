import { useId, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { describedBy, useApprovalText } from "./useApprovalText";
import {
  singleLineOutgoingText,
  withoutHiddenCharacters,
} from "../../helpers/connectors/outgoingText";
import { liveCardNotesFor } from "./liveCardNotes";
import { INLINE_TEXT_FIELD, INLINE_TITLE_FIELD } from "./interactions/cardStyles";
import type { IssueFieldProblem, IssueFields, IssueVerb } from "../../utils/issueApprovalFields";

const TITLE_PROBLEMS: ReadonlySet<IssueFieldProblem> = new Set(["missingTitle", "titleTooLong"]);

interface IssueApprovalFieldsProps {
  verb: IssueVerb;
  fields: IssueFields;
  /** True only while a pending card is being edited, so the inputs are never disabled. */
  editing: boolean;
  /** What blocks Send, and the id of the text that says why. */
  problem: IssueFieldProblem | null;
  problemsId: string;
  onChange: (patch: Partial<IssueFields>) => void;
}

type IssueFieldsLayoutProps = IssueApprovalFieldsProps & {
  /** The id of the live notes under the fields, while there are any. */
  notesId?: string;
};

/** An issue's title and description, or a comment's text, shown or edited. */
function IssueFieldsLayout({
  verb,
  fields,
  editing,
  problem,
  problemsId,
  onChange,
  notesId,
}: IssueFieldsLayoutProps): ReactElement {
  const { t } = useTranslation();
  const hasTitle = verb === "issue";
  // A comment has no title: no field, so no preview or live region either.
  const title = useApprovalText(
    editing && hasTitle ? fields.title : undefined,
    (title) => onChange({ title }),
    singleLineOutgoingText
  );
  const body = useApprovalText(
    editing ? fields.body : undefined,
    (body) => onChange({ body }),
    withoutHiddenCharacters
  );
  const titleInvalid = problem !== null && TITLE_PROBLEMS.has(problem);
  const bodyInvalid = problem !== null && !titleInvalid;
  // Both fields are described by the live notes (who Send notifies), and an
  // invalid one by what blocks Send too.
  const description = (
    isInvalid: boolean,
    previewId: string | undefined
  ): { "aria-invalid"?: true; "aria-describedby"?: string } => ({
    ...(isInvalid ? { "aria-invalid": true } : {}),
    ...describedBy(isInvalid && problemsId, notesId, previewId),
  });

  if (!editing) {
    return (
      <div>
        {hasTitle && (
          <p className="font-medium whitespace-pre-wrap break-words" dir="auto">
            {fields.title}
          </p>
        )}
        <p className="whitespace-pre-wrap break-words" dir="auto">
          {fields.body}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {hasTitle && (
        <input
          aria-label={t("connectors.approval.issue.titleLabel")}
          {...description(titleInvalid, title.describedBy)}
          type="text"
          className={INLINE_TITLE_FIELD}
          dir="auto"
          value={title.value}
          onChange={title.onChange}
        />
      )}
      {title.preview}
      <textarea
        aria-label={t(
          hasTitle ? "connectors.approval.issue.bodyLabel" : "connectors.approval.comment.bodyLabel"
        )}
        {...description(bodyInvalid, body.describedBy)}
        className={INLINE_TEXT_FIELD}
        dir="auto"
        value={body.value}
        onChange={body.onChange}
      />
      {body.preview}
    </div>
  );
}

/**
 * The card's fields, then the notes that follow them as the user edits
 * (GitHub's "This will notify @…"). They speak of what Send will do, so
 * they show only while the card is pending. The preview's own notes are
 * fixed at prepare; the card renders them after this.
 */
export function IssueApprovalFields({
  connectorId,
  pending,
  ...props
}: IssueApprovalFieldsProps & { connectorId: string; pending: boolean }): ReactElement {
  const { t, i18n } = useTranslation();
  const notesId = useId();
  const liveNotes = pending ? liveCardNotesFor(connectorId, props.fields, i18n.language) : [];
  const hasNotes = liveNotes.length > 0;
  return (
    <>
      <IssueFieldsLayout {...props} notesId={hasNotes ? notesId : undefined} />
      {hasNotes && (
        <div id={notesId}>
          {liveNotes.map((note) => (
            <p
              key={note.key}
              className="mt-1 text-xs text-muted-foreground agent:text-[13px]"
              dir="auto"
            >
              {t(note.key, note.values)}
            </p>
          ))}
        </div>
      )}
    </>
  );
}
