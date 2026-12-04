import { useState, type ChangeEvent, type ClipboardEvent } from "react";

// The store keeps what Send sends. Pasted text is cleaned as it is pasted,
// so the field shows what goes out. Typing keeps the raw text in the field:
// replacing it on each keystroke would reset Chromium's caret and Undo, and
// a direction mark dropped while the user deletes and retypes a digit beside
// it would not come back.
export function useApprovalText(
  value: string | undefined,
  onChange: (value: string) => void,
  normalize: (value: string) => string
) {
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
    onPaste(event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
      const field = event.currentTarget;
      const { value: current, selectionStart, selectionEnd } = field;
      const pasted = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
      // Clean the field as the paste leaves it: whether a direction mark or
      // joiner stays depends on the text beside it.
      const prefix = current.slice(0, selectionStart ?? current.length);
      const suffix = current.slice(selectionEnd ?? current.length);
      const next = prefix + pasted + suffix;
      const cleaned = normalize(next);
      if (cleaned === next) return;
      const fits =
        cleaned.length >= prefix.length + suffix.length &&
        cleaned.startsWith(prefix) &&
        cleaned.endsWith(suffix);
      if (!fits) field.select();
      const inserted = fits
        ? cleaned.slice(prefix.length, cleaned.length - suffix.length)
        : cleaned;
      // insertText keeps the paste in the native Undo history.
      if (field.ownerDocument.execCommand("insertText", false, inserted)) event.preventDefault();
      else field.setSelectionRange(selectionStart, selectionEnd);
    },
  };
}
