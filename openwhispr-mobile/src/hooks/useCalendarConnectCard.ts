import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { useAuthStore } from '@/store/useAuthStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';

/** Google Calendar can only be connected on iOS today, as in Settings. */
export const CALENDAR_CONNECT_AVAILABLE = Platform.OS === 'ios';

/**
 * Whether Notes offers to connect a calendar: to a signed-in user, where Google Calendar can be
 * connected, while no Google account is connected. Nothing shows until accounts have been read,
 * so the row never flashes.
 */
export function useCalendarConnectCard(): { visible: boolean } {
  const userId = useAuthStore((state) => calendarOwnerUserId(state.user));
  const accountCount = useGoogleCalendarStore(
    (state) => state.accounts.filter((account) => account.ownerUserId === userId).length,
  );
  const load = useGoogleCalendarStore((state) => state.load);
  const [accountsRead, setAccountsRead] = useState(false);

  useEffect(() => {
    setAccountsRead(false);
    if (!userId || !CALENDAR_CONNECT_AVAILABLE) return;
    let cancelled = false;
    load()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAccountsRead(true);
      });
    return () => {
      cancelled = true;
    };
  }, [load, userId]);

  const visible = !!userId && CALENDAR_CONNECT_AVAILABLE && accountsRead && accountCount === 0;

  return { visible };
}
