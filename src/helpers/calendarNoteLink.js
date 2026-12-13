// Mobile keeps Google calendar and account metadata with the instance ID.
// Resolve it at lookup time so desktop edits preserve the mobile link on sync.
export function mobileGoogleEventId(link) {
  if (typeof link !== "string" || !link.trimStart().startsWith("{")) return null;
  try {
    const ref = JSON.parse(link);
    if (
      (ref.provider === "google_calendar" || ref.provider === "google") &&
      typeof ref.calendarId === "string" &&
      ref.calendarId &&
      typeof ref.eventId === "string" &&
      ref.eventId
    ) {
      return ref.eventId;
    }
  } catch {
    // Unreadable links must never be treated as an unlinked meeting.
  }
  return null;
}
