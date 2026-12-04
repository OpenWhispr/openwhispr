import { useCallback, useRef, useState, type ChangeEvent, type ClipboardEvent } from "react";

type ApprovalTextField = HTMLInputElement | HTMLTextAreaElement;

const LINE_BREAK_CHAR = /[\r\n\u2028\u2029]/;

// Minimal differing span between current and cleaned, without splitting a
// UTF-16 surrogate pair at either boundary.
function minimalReplacement(current: string, cleaned: string) {
  let start = 0;
  const minLength = Math.min(current.length, cleaned.length);
  while (start < minLength && current.charCodeAt(start) === cleaned.charCodeAt(start)) {
    start++;
  }
  if (start > 0) {
    const prev = current.charCodeAt(start - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) start--;
  }
  let currentEnd = current.length;
  let cleanedEnd = cleaned.length;
  while (
    currentEnd > start &&
    cleanedEnd > start &&
    current.charCodeAt(currentEnd - 1) === cleaned.charCodeAt(cleanedEnd - 1)
  ) {
    currentEnd--;
    cleanedEnd--;
  }
  if (currentEnd < current.length) {
    const next = current.charCodeAt(currentEnd);
    if (next >= 0xdc00 && next <= 0xdfff) {
      currentEnd++;
      cleanedEnd++;
    }
  }
  return {
    replaceStart: start,
    replaceEnd: currentEnd,
    inserted: cleaned.slice(start, cleanedEnd),
  };
}

// Where the caret lands in `cleaned` right after the inserted slice ending at
// `nextCaret` in `next`.
function cleanedCaretOffset(next: string, nextCaret: number, cleaned: string): number {
  let i = 0;
  let j = 0;
  while (i < nextCaret && j < cleaned.length) {
    if (next.charCodeAt(i) === cleaned.charCodeAt(j)) {
      i++;
      j++;
    } else if (LINE_BREAK_CHAR.test(next[i])) {
      if (cleaned[j] === "\n") {
        i += next[i] === "\r" && i + 1 < nextCaret && next[i + 1] === "\n" ? 2 : 1;
        j++;
      } else if (cleaned[j] === " ") {
        while (i < nextCaret && LINE_BREAK_CHAR.test(next[i])) i++;
        j++;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  if (j > 0 && j < cleaned.length) {
    const code = cleaned.charCodeAt(j);
    if (code >= 0xdc00 && code <= 0xdfff) j++;
  }
  return j;
}

function cleanInsert(
  field: ApprovalTextField,
  rawInserted: string,
  event: { preventDefault(): void },
  normalize: (value: string) => string
) {
  const { value: current, selectionStart, selectionEnd, selectionDirection } = field;
  const pasted = rawInserted.replace(/\r\n?/g, "\n");
  // Clean the field as the insertion leaves it: whether a direction mark or
  // joiner stays depends on the text beside it.
  const start = selectionStart ?? current.length;
  const end = selectionEnd ?? current.length;
  const prefix = current.slice(0, start);
  const suffix = current.slice(end);
  const next = prefix + pasted + suffix;
  const cleaned = normalize(next);
  if (cleaned === next) return;
  const fits =
    cleaned.length >= prefix.length + suffix.length &&
    cleaned.startsWith(prefix) &&
    cleaned.endsWith(suffix);
  const { replaceStart, replaceEnd, inserted } = fits
    ? {
        replaceStart: start,
        replaceEnd: end,
        inserted: cleaned.slice(prefix.length, cleaned.length - suffix.length),
      }
    : minimalReplacement(current, cleaned);
  if (inserted === "" && replaceStart === replaceEnd) {
    event.preventDefault();
    return;
  }
  if (!fits) field.setSelectionRange(replaceStart, replaceEnd);
  // insertText/delete keep the edit in the native Undo history.
  const applied =
    inserted === ""
      ? field.ownerDocument.execCommand("delete")
      : field.ownerDocument.execCommand("insertText", false, inserted);
  if (applied) {
    event.preventDefault();
    if (!fits) {
      const caret = cleanedCaretOffset(next, prefix.length + pasted.length, cleaned);
      field.setSelectionRange(caret, caret);
    }
  } else {
    field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
  }
}

// The store keeps what Send sends. Pasted and dropped text is cleaned in place,
// so the field shows what goes out. Typing keeps the raw text in the field
// until blur: replacing it on each keystroke would reset Chromium's caret and
// Undo, and a direction mark dropped while the user deletes and retypes a
// digit beside it would not come back.
export function useApprovalText(
  value: string | undefined,
  onChange: (value: string) => void,
  normalize: (value: string) => string
) {
  const [edit, setEdit] = useState<{ raw: string; outgoing: string } | null>(null);
  const normalizeRef = useRef(normalize);
  normalizeRef.current = normalize;

  // A voice edit or leaving edit mode supersedes the local buffer.
  const activeEdit = edit && edit.outgoing === value ? edit : null;
  if (edit && !activeEdit) setEdit(null);

  const ref = useCallback((field: ApprovalTextField | null) => {
    if (!field) return;
    // Chromium fires cancelable beforeinput(insertFromDrop) after placing the
    // caret at the drop point, so cleaning here lands at the dropped position.
    const beforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (inputEvent.inputType !== "insertFromDrop" || !inputEvent.cancelable) return;
      const dropped = inputEvent.data ?? inputEvent.dataTransfer?.getData("text/plain");
      if (dropped == null) return;
      cleanInsert(field, dropped, inputEvent, normalizeRef.current);
    };
    field.addEventListener("beforeinput", beforeInput);
    return () => {
      field.removeEventListener("beforeinput", beforeInput);
    };
  }, []);

  return {
    ref,
    value: activeEdit?.raw ?? value,
    onChange(event: ChangeEvent<ApprovalTextField>) {
      const raw = event.target.value;
      const outgoing = normalize(raw);
      setEdit(raw === outgoing ? null : { raw, outgoing });
      onChange(outgoing);
    },
    onPaste(event: ClipboardEvent<ApprovalTextField>) {
      cleanInsert(event.currentTarget, event.clipboardData.getData("text/plain"), event, normalize);
    },
    onBlur() {
      setEdit(null);
    },
  };
}
