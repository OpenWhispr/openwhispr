import { Pressable } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/ui/Text';
import type { CalendarIssue } from '@/lib/calendar/calendarAccountStatus';

export function CalendarSyncNotice({ issue }: { issue: CalendarIssue }) {
  if (!issue) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="Opens Google Calendar settings"
      onPress={() => router.push('/(account)/google-calendar')}
      className="px-4 py-3 active:opacity-70"
    >
      <Text className="text-[15px] text-secondaryLabel">
        {issue === 'needs_reconnect'
          ? 'Reconnect Google Calendar to see all your meetings.'
          : 'Couldn’t refresh Google Calendar. Meetings may be out of date.'}
        <Text className="font-semibold text-link">{' Calendar settings'}</Text>
      </Text>
    </Pressable>
  );
}
