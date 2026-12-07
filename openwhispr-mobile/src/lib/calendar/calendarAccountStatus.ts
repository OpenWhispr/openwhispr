import type { GoogleCalendarAccount } from '@/data/calendarTypes';

// Anonymous sessions have a temporary id replaced on sign-up/sign-in and must not own calendars.
export function calendarOwnerUserId(
  user: { id?: string | null; isAnonymous?: boolean | null } | null | undefined,
): string | null {
  return user?.id && !user.isAnonymous ? user.id : null;
}

// A temporary sync failure leaves the last event window usable. Revoked credentials don't.
export function canUseCalendar(account: GoogleCalendarAccount): boolean {
  return account.status === 'connected' || account.status === 'error';
}

export type CalendarIssue = 'needs_reconnect' | 'error' | null;

export function calendarIssue(accounts: GoogleCalendarAccount[]): CalendarIssue {
  if (accounts.some((account) => account.status === 'needs_reconnect')) return 'needs_reconnect';
  return accounts.some((account) => account.status === 'error') ? 'error' : null;
}
