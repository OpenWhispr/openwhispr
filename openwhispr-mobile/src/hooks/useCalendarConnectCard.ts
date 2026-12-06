import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { useAuthStore } from '@/store/useAuthStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';

/** Google Calendar can only be connected on iOS today, as in Settings. */
export const CALENDAR_CONNECT_AVAILABLE = Platform.OS === 'ios';

export function calendarCardDismissedKey(userId: string): string {
  return `notes.calendarConnectCard.dismissed.${userId}`;
}

/**
 * Whether Notes offers to connect a calendar: to a signed-in user, where Google Calendar can be
 * connected, while no Google account is connected and until they dismiss the card. Nothing shows
 * until both the accounts and the dismissal have been read, so the card never flashes.
 */
export function useCalendarConnectCard(): { visible: boolean; dismiss: () => void } {
  const userId = useAuthStore((state) => calendarOwnerUserId(state.user));
  const accountCount = useGoogleCalendarStore(
    (state) => state.accounts.filter((account) => account.ownerUserId === userId).length,
  );
  const load = useGoogleCalendarStore((state) => state.load);
  const [accountsRead, setAccountsRead] = useState(false);
  const [dismissedFor, setDismissedFor] = useState<{ userId: string; dismissed: boolean } | null>(
    null,
  );

  useEffect(() => {
    setAccountsRead(false);
    if (!userId || !CALENDAR_CONNECT_AVAILABLE) return;
    let cancelled = false;
    load()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAccountsRead(true);
      });
    AsyncStorage.getItem(calendarCardDismissedKey(userId))
      .catch(() => null)
      .then((value) => {
        if (!cancelled) setDismissedFor({ userId, dismissed: value === '1' });
      });
    return () => {
      cancelled = true;
    };
  }, [load, userId]);

  const dismiss = useCallback(() => {
    if (!userId) return;
    setDismissedFor({ userId, dismissed: true });
    AsyncStorage.setItem(calendarCardDismissedKey(userId), '1').catch(() => undefined);
  }, [userId]);

  const visible =
    !!userId &&
    CALENDAR_CONNECT_AVAILABLE &&
    accountsRead &&
    accountCount === 0 &&
    dismissedFor?.userId === userId &&
    !dismissedFor.dismissed;

  return { visible, dismiss };
}
