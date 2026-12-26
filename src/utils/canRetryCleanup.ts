import type { TranscriptionItem } from "../types/electron";

// Old fallback rows have no marker. Offer a manual retry for unchanged raw
// text, but only show a failure notice when dictation recorded one.
export function canRetryCleanup(item: TranscriptionItem) {
  return (
    item.status === "completed" &&
    !item.deleted_at &&
    item.route_kind !== "translation" &&
    !!item.raw_text?.trim() &&
    (item.error_code === "CLEANUP_FAILED" || item.text === item.raw_text)
  );
}
