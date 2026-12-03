import { Fragment, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { recipientLabel, RIGHT_TO_LEFT } from "../../helpers/connectors/emailCompose";
import { describedBy, useApprovalText } from "./useApprovalText";
import { singleLineOutgoingText } from "../../helpers/connectors/outgoingText";
import {
  addressEditorText,
  parseAddressList,
  type EmailFieldProblems,
  type EmailFields,
} from "../../utils/emailApprovalFields";
import { cn } from "../lib/utils";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { INLINE_FIELD } from "./interactions/cardStyles";
import { HeaderRow } from "./interactions/HeaderRow";

interface EmailApprovalFieldsProps {
  fields: EmailFields;
  /** Inline editing. The card allows it only while the email can still be sent. */
  editing: boolean;
  /** Cc shows when it has addresses (or had them when the card opened). */
  showCc: boolean;
  /** The sending Gmail address, read only. */
  accountLabel: string;
  /** What blocks Send, and the id of the text that says why. */
  problems: EmailFieldProblems | null;
  problemsId: string;
  onChange: (patch: Partial<EmailFields>) => void;
}

// Which fields a problem is about, for aria-invalid.
function invalidFields(
  fields: EmailFields,
  problems: EmailFieldProblems | null
): { to: boolean; cc: boolean; subject: boolean } {
  const hasInvalid = (list: string[]): boolean =>
    Boolean(problems && list.some((address) => problems.invalid.includes(address)));
  const tooMany = Boolean(problems?.tooManyRecipients);
  return {
    to: hasInvalid(fields.to) || Boolean(problems?.missingTo) || tooMany,
    cc: hasInvalid(fields.cc) || tooMany,
    subject: Boolean(problems?.subjectTooLong),
  };
}

function RecipientList({ addresses }: { addresses: string[] }) {
  return addresses.map((address, index) => (
    <Fragment key={index}>
      {index > 0 && ", "}
      <bdi dir="ltr">{recipientLabel(address)}</bdi>
    </Fragment>
  ));
}

// A pasted "Name <address>" (Outlook's "Last, First <address>" too) sends to
// the bare address, so the card shows what it resolved to: a typed entry
// read as part of a name can't disappear unnoticed.
function ResolvedAddresses({ addresses }: { addresses: string[] }): ReactElement | null {
  const { t } = useTranslation();
  if (addresses.length === 0) return null;
  return (
    <p
      className="break-words ps-18 text-xs text-muted-foreground agent:ps-16 agent:text-[13px]"
      dir="auto"
    >
      <BidiInterpolatedText
        text={t("connectors.approval.email.sendsTo", { addresses: BIDI_VALUE_TOKEN })}
        value={<RecipientList addresses={addresses} />}
      />
    </p>
  );
}

// Chromium's native beforeinput covers both keyboard input and paste.
// Inserting the line breaks in that edit keeps Undo and Redo intact.
function attachAddressInput(editor: HTMLTextAreaElement | null) {
  if (!editor) return;
  // Chromium otherwise selects the entire list on Undo of a reformatted edit.
  const history: { from: string; to: string; undo: () => void; redo: () => void }[] = [];
  let position = 0;
  let previous = editor.value;
  const replaceList = (formatted: string, caret?: number) => {
    const { value, selectionStart, selectionEnd, selectionDirection } = editor;
    const restore = () =>
      editor.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    const advance = () =>
      caret === undefined ? restore() : editor.setSelectionRange(caret, caret);
    editor.select();
    if (!editor.ownerDocument.execCommand("insertText", false, formatted)) {
      restore();
      return false;
    }
    advance();
    history.push({ from: value, to: formatted, undo: restore, redo: advance });
    position = history.length;
    return true;
  };
  const beforeInput = (event: InputEvent) => {
    if (!event.cancelable || event.isComposing || event.data == null) return;
    const { value, selectionStart, selectionEnd } = editor;
    const inserted = event.data.replace(/\r\n?/g, "\n");
    const prefix = value.slice(0, selectionStart);
    const suffix = value.slice(selectionEnd);
    const next = prefix + inserted + suffix;
    const formatted = addressEditorText(next);
    if (formatted === next) return;

    // The first RTL letter can also change separators outside the selection.
    const caret = prefix.length + inserted.length;
    const insertedText =
      formatted.startsWith(prefix) && formatted.endsWith(suffix)
        ? editor.ownerDocument.execCommand(
            "insertText",
            false,
            formatted.slice(prefix.length, caret)
          )
        : replaceList(formatted, caret);
    if (insertedText) event.preventDefault();
  };
  // IME edits are not cancellable. Wait for the composition to finish,
  // then give any new separators their own undoable edit.
  const compositionEnd = () => {
    const formatted = addressEditorText(editor.value);
    if (formatted !== editor.value) replaceList(formatted);
  };
  // Only full-list replacements need help with selection. Match both sides
  // of the edit so unrelated native Undo/Redo steps keep their own caret.
  const input = (event: Event) => {
    const { inputType } = event as InputEvent;
    const current = editor.value;
    if (inputType === "historyUndo") {
      const edit = history[position - 1];
      if (edit?.to === previous && edit.from === current) {
        position--;
        edit.undo();
      }
    } else if (inputType === "historyRedo") {
      const edit = history[position];
      if (edit?.from === previous && edit.to === current) {
        position++;
        edit.redo();
      }
    } else {
      history.length = position;
    }
    previous = current;
  };
  editor.addEventListener("input", input);
  editor.addEventListener("beforeinput", beforeInput);
  editor.addEventListener("compositionend", compositionEnd);
  return () => {
    editor.removeEventListener("input", input);
    editor.removeEventListener("beforeinput", beforeInput);
    editor.removeEventListener("compositionend", compositionEnd);
  };
}

// Keep the unparsed text while editing, including a newly typed separator
// and any pasted display names. Only the parsed addresses reach Send.
function RecipientEditor({
  addresses,
  label,
  onChange,
  ...validity
}: {
  addresses: string[];
  label: string;
  onChange: (addresses: string[]) => void;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(() =>
    addresses.join(addresses.some((address) => RIGHT_TO_LEFT.test(address)) ? "\n" : ", ")
  );
  return (
    <>
      <HeaderRow label={label}>
        <textarea
          ref={attachAddressInput}
          aria-label={label}
          title={t("connectors.approval.email.addressHint")}
          {...validity}
          rows={1}
          className={cn(INLINE_FIELD, "field-sizing-content max-h-36 resize-none")}
          dir="ltr"
          value={text}
          onChange={({ target }) => {
            setText(target.value);
            onChange(parseAddressList(target.value));
          }}
        />
      </HeaderRow>
      {(text.includes("<") ||
        RIGHT_TO_LEFT.test(text) ||
        addresses.some((address) => recipientLabel(address) !== address)) && (
        <ResolvedAddresses addresses={addresses} />
      )}
    </>
  );
}

// Mounted only while editing, so every edit session starts from the draft.
function EmailFieldsEditor({
  fields,
  showCc,
  problems,
  problemsId,
  onChange,
}: Omit<EmailApprovalFieldsProps, "editing" | "accountLabel">): ReactElement {
  const { t } = useTranslation();
  const subject = useApprovalText(
    fields.subject,
    (subject) => onChange({ subject }),
    singleLineOutgoingText
  );
  const invalid = invalidFields(fields, problems);
  const validity = (isInvalid: boolean): { "aria-invalid"?: true; "aria-describedby"?: string } =>
    isInvalid ? { "aria-invalid": true, "aria-describedby": problemsId } : {};
  return (
    <>
      <RecipientEditor
        label={t("connectors.approval.email.toLabel")}
        addresses={fields.to}
        {...validity(invalid.to)}
        onChange={(to) => onChange({ to })}
      />
      {showCc && (
        <RecipientEditor
          label={t("connectors.approval.email.ccLabel")}
          addresses={fields.cc}
          {...validity(invalid.cc)}
          onChange={(cc) => onChange({ cc })}
        />
      )}
      <HeaderRow label={t("connectors.approval.email.subjectLabel")}>
        <input
          aria-label={t("connectors.approval.email.subjectLabel")}
          data-approval-field="subject"
          {...validity(invalid.subject)}
          {...describedBy(invalid.subject && problemsId, subject.describedBy)}
          type="text"
          className={cn(INLINE_FIELD, "font-medium")}
          dir="auto"
          value={subject.value}
          onChange={subject.onChange}
        />
      </HeaderRow>
      {subject.preview}
    </>
  );
}

// Display only: a non-ASCII domain also shows the punycode form it routes to
// (recipientLabel), same as destinationLabel and the tool step, so a
// single-script look-alike domain doesn't pass as the real one. Editing
// still reads and writes the raw address.
function EmailFieldsView({ fields, showCc }: { fields: EmailFields; showCc: boolean }) {
  const { t } = useTranslation();
  const value = (text: ReactNode, className = "") => (
    <span className={`min-w-0 flex-1 break-words text-foreground ${className}`} dir="auto">
      {text}
    </span>
  );
  return (
    <>
      <HeaderRow label={t("connectors.approval.email.toLabel")}>
        {value(<RecipientList addresses={fields.to} />)}
      </HeaderRow>
      {showCc && fields.cc.length > 0 && (
        <HeaderRow label={t("connectors.approval.email.ccLabel")}>
          {value(<RecipientList addresses={fields.cc} />)}
        </HeaderRow>
      )}
      <HeaderRow label={t("connectors.approval.email.subjectLabel")}>
        {value(fields.subject, "whitespace-pre-wrap font-medium")}
      </HeaderRow>
    </>
  );
}

/** The email card's To, Cc and Subject, shown or edited inline, and who it is from. */
export function EmailApprovalFields({
  editing,
  accountLabel,
  ...props
}: EmailApprovalFieldsProps): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      {editing ? (
        <EmailFieldsEditor {...props} />
      ) : (
        <EmailFieldsView fields={props.fields} showCc={props.showCc} />
      )}
      <HeaderRow label={t("connectors.approval.email.fromLabel")}>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" dir="auto">
          {accountLabel}
        </span>
      </HeaderRow>
    </>
  );
}
