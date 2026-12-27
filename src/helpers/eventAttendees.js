// ESM like calendarCacheWindow.js: shared with the renderer, where Vite only
// handles ESM source files; main-process CJS callers load it via Node's
// require(esm) with module-syntax detection.

// Rooms, resources, groups and holiday calendars Google lists as attendees.
export const NON_PERSON_CALENDAR_ADDRESS = /@(?:[^@]+\.)?calendar\.google\.com$/i;

/**
 * Whether an event's attendee belongs on a note made from it: rooms and other
 * resources are booked rather than invited, and a guest who declined isn't
 * coming. The user (`self`) stays whatever they answered, since they are the
 * one recording. Notes created before this rule may still hold rooms, so
 * speaker counts skip `resource` attendees on their own.
 */
export function isEventGuest(attendee) {
  return (
    attendee.resource !== true && (attendee.self === true || attendee.responseStatus !== "declined")
  );
}

/**
 * Human display names from calendar participants for STT keyterm biasing.
 * Skips rooms, declined non-self guests, and raw email strings, deduplicating case-insensitively.
 */
export function extractAttendeeNames(attendees) {
  if (!Array.isArray(attendees) || attendees.length === 0) return [];
  const names = [];
  const seen = new Set();
  for (const attendee of attendees) {
    if (!attendee || typeof attendee !== "object" || !isEventGuest(attendee)) continue;
    const name = typeof attendee.displayName === "string" ? attendee.displayName.trim() : "";
    if (!name || name.includes("@")) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

/**
 * An event's attendees JSON for the note it creates. Each guest is tagged with
 * the event (`addedByEvent`) so removing the event later takes them off again,
 * except the user (`self`), who recorded the note whichever event it links.
 */
export function tagEventAttendeesJson(attendeesJson, eventId) {
  if (!attendeesJson || !eventId) return attendeesJson || null;
  try {
    const attendees = JSON.parse(attendeesJson);
    if (!Array.isArray(attendees)) return attendeesJson;
    return JSON.stringify(
      attendees
        .filter((attendee) => !attendee || typeof attendee !== "object" || isEventGuest(attendee))
        .map((attendee) =>
          attendee && typeof attendee === "object" && attendee.self !== true
            ? { ...attendee, addedByEvent: eventId }
            : attendee
        )
    );
  } catch {
    return attendeesJson;
  }
}
