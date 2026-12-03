import { useId, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { RIGHT_TO_LEFT } from "../../helpers/connectors/outgoingText";

const INVISIBLE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const LINE_BREAK = /\r\n?|[\u2028\u2029]/gu;
const DIRECTION_MARKS = /[\u200E\u200F\u061C]/gu;

// Whether the outgoing text would look different from what's in the field.
// Characters that draw nothing are dropped without notice: the field already
// looks like what is sent. What shows: a line break turned into a space, and a
// direction mark dropped from right-to-left text, which can reorder it.
export function differsVisibly(raw: string, outgoing: string): boolean {
  const drawn = (text: string) => text.replace(LINE_BREAK, "\n").replace(INVISIBLE, "");
  if (drawn(raw) !== drawn(outgoing)) return true;
  const marks = (text: string) => (text.match(DIRECTION_MARKS) ?? []).join("");
  return RIGHT_TO_LEFT.test(raw) && marks(raw) !== marks(outgoing);
}

// Joins the ids a field is described by, leaving out the absent ones.
export function describedBy(...ids: (string | false | null | undefined)[]): {
  "aria-describedby"?: string;
} {
  const joined = ids.filter(Boolean).join(" ");
  return joined ? { "aria-describedby": joined } : {};
}

// Replacing a controlled field's text on each keystroke resets Chromium's
// selection and Undo history. It can also erase a direction mark while the
// user is between deleting and retyping a digit. Keep the native edit intact
// and, when what Send sends would look different, show it under the field.
export function useApprovalText(
  value: string | undefined,
  onChange: (value: string) => void,
  normalize: (value: string) => string
) {
  const { t } = useTranslation();
  const previewId = useId();
  const [edit, setEdit] = useState<{ raw: string; outgoing: string } | null>(null);
  // A voice edit or leaving edit mode supersedes the local buffer.
  if (edit && edit.outgoing !== value) setEdit(null);
  const shown = edit !== null && value !== undefined && differsVisibly(edit.raw, value);

  return {
    value: edit?.raw ?? value,
    onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
      const raw = event.target.value;
      const outgoing = normalize(raw);
      setEdit(raw === outgoing ? null : { raw, outgoing });
      onChange(outgoing);
    },
    /** The preview's id while it shows, for the field's aria-describedby. */
    describedBy: shown ? previewId : undefined,
    // The label is a live region that stays mounted while the field is
    // edited, so a screen reader hears when the preview appears, once, not
    // the whole text again on every keystroke. The field is described by the
    // preview, so its text is read with the field.
    preview: value !== undefined && (
      <div id={shown ? previewId : undefined} className={shown ? "my-1 min-w-0" : undefined}>
        <p role="status" className="text-xs text-muted-foreground">
          {shown ? t("connectors.approval.sendsAs") : null}
        </p>
        {shown && (
          <p dir="auto" className="whitespace-pre-wrap break-words text-foreground">
            {value}
          </p>
        )}
      </div>
    ),
  };
}
