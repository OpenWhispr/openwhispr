import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { LocalCalendarRepository } from './local/calendarRepository';
import type { CalendarRepository } from './calendarTypes';

let defaultCalendarRepository: LocalCalendarRepository | null = null;

// Invalidate outstanding authorizations even if the same user signs in again.
export function resetCalendarRepository(): void {
  defaultCalendarRepository = null;
}

export function getCalendarRepository(): CalendarRepository {
  const { useAuthStore } = require('@/store/useAuthStore') as typeof import('@/store/useAuthStore');

  const ownerUserId = calendarOwnerUserId(useAuthStore.getState().user);
  if (defaultCalendarRepository?.ownerUserId !== ownerUserId) {
    defaultCalendarRepository = new LocalCalendarRepository(undefined, ownerUserId);
  }
  return defaultCalendarRepository;
}

export const calendarRepository: CalendarRepository = new Proxy({} as CalendarRepository, {
  get(_target, property) {
    const repo = getCalendarRepository();
    const value = Reflect.get(repo, property);
    return typeof value === 'function' ? value.bind(repo) : value;
  },
});
