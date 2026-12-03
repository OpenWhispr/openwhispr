import { useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";

// Replacing a controlled field's text on each keystroke resets Chromium's
// selection and Undo history. It can also erase a direction mark while the
// user is between deleting and retyping a digit. Keep the native edit intact
// and show the exact outgoing value whenever the two differ.
export function useApprovalText(
  value: string | undefined,
  onChange: (value: string) => void,
  normalize: (value: string) => string
) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState<{ raw: string; outgoing: string } | null>(null);
  // A voice edit or leaving edit mode supersedes the local buffer.
  if (edit && edit.outgoing !== value) setEdit(null);

  return {
    value: edit?.raw ?? value,
    onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
      const raw = event.target.value;
      const outgoing = normalize(raw);
      setEdit(raw === outgoing ? null : { raw, outgoing });
      onChange(outgoing);
    },
    preview: edit && (
      <div className="my-1 min-w-0">
        <p className="text-xs text-muted-foreground">{t("transcriptionPreview.label")}</p>
        <p dir="auto" className="whitespace-pre-wrap break-words text-foreground">
          {value}
        </p>
      </div>
    ),
  };
}
