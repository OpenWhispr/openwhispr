import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { useAuthStore } from '@/store/useAuthStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';

/** Google Calendar can only be connected on iOS today, as in Settings. */
export const CALENDAR_CONNECT_AVAILABLE = Platform.OS === 'ios';

/**
 * Whether Notes offers to connect a calendar: to a signed-in user, where Google Calendar can be
 * connected, while no Google account is connected. Nothing shows until accounts have been read
 * for the current user, so the row never flashes.
 */
export function useCalendarConnectCard(): { visible: boolean } {
  const userId = useAuthStore((state) => calendarOwnerUserId(state.user));
  const hasAccount = useGoogleCalendarStore((state) =>
    state.accounts.some((account) => account.ownerUserId === userId),
  );
  const load = useGoogleCalendarStore((state) => state.load);
  const [readForUserId, setReadForUserId] = useState<string | null>(null);

  useEffect(() => {
    if (!userId || !CALENDAR_CONNECT_AVAILABLE) {
      setReadForUserId(null);
      return;
    }
    let cancelled = false;
    load()
      .then(() => {
        if (!cancelled && !useGoogleCalendarStore.getState().error) {
          setReadForUserId(userId);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [load, userId]);

  const visible = !!userId && CALENDAR_CONNECT_AVAILABLE && readForUserId === userId && !hasAccount;

  return { visible };
}
