import { useSyncExternalStore } from "react";

export type CalendarOAuthAvailability = { google: boolean; microsoft: boolean };

const NONE: CalendarOAuthAvailability = { google: false, microsoft: false };

let availability: CalendarOAuthAvailability = NONE;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function load(): Promise<void> {
  if (!loading) {
    loading = Promise.resolve(window.electronAPI?.calendarGetOAuthAvailability?.())
      .then((result) => {
        if (!result) return;
        availability = { google: result.google === true, microsoft: result.microsoft === true };
        listeners.forEach((listener) => listener());
      })
      .catch(() => {});
  }
  return loading;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  void load();
  return () => listeners.delete(listener);
}

export function getCalendarOAuthAvailability(): CalendarOAuthAvailability {
  if (typeof window !== "undefined") void load();
  return availability;
}

export function useCalendarOAuthAvailability(): CalendarOAuthAvailability {
  return useSyncExternalStore(subscribe, getCalendarOAuthAvailability, () => NONE);
}
