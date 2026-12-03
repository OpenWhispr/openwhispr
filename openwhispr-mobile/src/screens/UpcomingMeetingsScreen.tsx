import type { ReactElement } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { TabScreenHeader } from '@/components/ui/TabScreenHeader';
import { GlassBackButton } from '@/components/ui/GlassBackButton';
import { readableColumn } from '@/components/ui/readableColumn';
import { HasNoteBadge } from '@/components/notes/ComingUpSection';
import { useOpenMeetingNote } from '@/hooks/useOpenMeetingNote';
import { useTodaysMeetings, type TodaysMeeting } from '@/hooks/useTodaysMeetings';
import { DEFAULT_MEETING_TITLE } from '@/lib/notes/meetingConstants';
import {
  formatMeetingLength,
  formatMeetingStart,
  meetingAttendees,
  meetingStartsIn,
} from '@/lib/calendar/upcomingMeetings';

/** "Today · Wed 3 Dec", in the device's own date order. */
function todayHeading(now: Date): string {
  const day = now.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  return `Today · ${day}`;
}

function MeetingRow({
  meeting,
  next,
  now,
  onPress,
}: {
  meeting: TodaysMeeting;
  next: boolean;
  now: Date;
  onPress: () => void;
}) {
  const { event } = meeting;
  const title = event.summary?.trim() || DEFAULT_MEETING_TITLE;
  const people = meetingAttendees(event).length;
  const details = [
    formatMeetingLength(event),
    people > 0 ? `${people} ${people === 1 ? 'person' : 'people'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable
      testID={`upcoming-meeting-${event.id}`}
      accessibilityRole="button"
      onPress={onPress}
      className="flex-row items-center gap-3 px-4 py-3 active:bg-tertiarySystemFill"
    >
      <Text
        style={{ fontVariant: ['tabular-nums'] }}
        className={`w-[64px] text-[14px] ${next ? 'font-semibold text-link' : 'text-secondaryLabel'}`}
      >
        {formatMeetingStart(event)}
      </Text>
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 shrink text-[16px] font-medium text-label">
            {title}
          </Text>
          {meeting.noteId != null ? <HasNoteBadge /> : null}
        </View>
        <Text className="text-[13px] text-secondaryLabel">{details}</Text>
      </View>
      {next ? (
        <Text className="text-[13px] font-semibold text-link">
          {meetingStartsIn(event, now).toLowerCase()}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** The rest of today's meetings, from Coming up's Show more. */
export default function UpcomingMeetingsScreen(): ReactElement {
  const { meetings, now } = useTodaysMeetings();
  const openMeeting = useOpenMeetingNote();
  return (
    <View className="flex-1 bg-systemBackground">
      <TabScreenHeader
        title="Coming up"
        left={<GlassBackButton fallbackRoute="/(tabs)/(notes)" />}
      />
      <ScrollView contentContainerStyle={[readableColumn, { padding: 16, paddingBottom: 48 }]}>
        <Text className="px-4 pb-1.5 text-[13px] uppercase tracking-wider text-secondaryLabel">
          {todayHeading(now)}
        </Text>
        {meetings.length > 0 ? (
          <View
            style={{ borderCurve: 'continuous' }}
            className="overflow-hidden rounded-[18px] bg-secondarySystemGroupedBackground"
          >
            {meetings.map((meeting, index) => (
              <View key={meeting.event.id}>
                {index > 0 ? <View className="ml-[92px] h-px bg-separator/50" /> : null}
                <MeetingRow
                  meeting={meeting}
                  next={index === 0}
                  now={now}
                  onPress={() => openMeeting(meeting)}
                />
              </View>
            ))}
          </View>
        ) : (
          <Text className="px-4 pt-2 text-[15px] text-secondaryLabel">
            No more meetings today. Time for a break.
          </Text>
        )}
      </ScrollView>
    </View>
  );
}
