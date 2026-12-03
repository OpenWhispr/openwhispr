import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { AttendeeStack } from '@/components/notes/AttendeeAvatars';
import type { TodaysMeeting } from '@/hooks/useTodaysMeetings';
import { DEFAULT_MEETING_TITLE } from '@/lib/notes/meetingConstants';
import {
  formatMeetingTimeRange,
  meetingAttendees,
  meetingStartsIn,
} from '@/lib/calendar/upcomingMeetings';
import { safeHaptics } from '@/lib/utils';

const CARD_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.06,
  shadowRadius: 8,
  shadowOffset: { width: 0, height: 2 },
  elevation: 2,
};

/** Marks a meeting that already has a note, so a tap is known to open it rather than start one. */
export function HasNoteBadge() {
  return (
    <View
      testID="meeting-has-note"
      accessibilityLabel="Has a note"
      className="flex-row items-center gap-1 rounded-full bg-link/10 px-2 py-0.5"
    >
      <SystemIcon name="doc.text.fill" mdName="FileText" size={11} color="link" />
      <Text className="text-[12px] font-semibold text-link">Note</Text>
    </View>
  );
}

function NextMeetingCard({
  meeting,
  now,
  onPress,
}: {
  meeting: TodaysMeeting;
  now: Date;
  onPress: () => void;
}) {
  const { event } = meeting;
  const title = event.summary?.trim() || DEFAULT_MEETING_TITLE;
  const startsIn = meetingStartsIn(event, now);
  const range = formatMeetingTimeRange(event);
  return (
    <Pressable
      testID="coming-up-card"
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${startsIn}, ${range}${meeting.noteId != null ? ', has a note' : ''}`}
      accessibilityHint={meeting.noteId != null ? 'Opens its note' : 'Starts a note for it'}
      onPress={onPress}
      style={({ pressed }) => [
        CARD_SHADOW,
        { borderCurve: 'continuous', opacity: pressed ? 0.85 : 1 },
      ]}
      className="flex-row overflow-hidden rounded-[18px] border border-separator/40 bg-secondarySystemGroupedBackground"
    >
      <View className="w-[3px] bg-link" />
      <View className="min-w-0 flex-1 gap-1.5 py-3.5 pl-3.5 pr-4">
        <View className="flex-row items-start gap-2">
          <Text numberOfLines={2} className="min-w-0 flex-1 text-[17px] font-semibold text-label">
            {title}
          </Text>
          {meeting.noteId != null ? <HasNoteBadge /> : null}
        </View>
        <Text className="text-[14px] text-secondaryLabel">
          <Text className="font-semibold text-link">{startsIn}</Text>
          {` · ${range}`}
        </Text>
        {meetingAttendees(event).length > 0 ? (
          <View className="pt-1">
            <AttendeeStack participants={meetingAttendees(event)} />
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

/** What Coming up shows once today's meetings are over. */
function BreakCard() {
  return (
    <View
      testID="coming-up-break"
      style={[CARD_SHADOW, { borderCurve: 'continuous' }]}
      className="flex-row items-center gap-3.5 rounded-[18px] border border-separator/40 bg-secondarySystemGroupedBackground p-4"
    >
      <View className="h-11 w-11 items-center justify-center rounded-full bg-link/10">
        <SystemIcon name="cup.and.saucer.fill" mdName="Coffee" size={20} color="link" />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-[16px] font-semibold text-label">Time for a break</Text>
        <Text className="text-[14px] leading-5 text-secondaryLabel">
          No more meetings today. Stretch, sip, or catch up on notes.
        </Text>
      </View>
    </View>
  );
}

/**
 * Notes' Coming up: the next meeting today, or a break once there are none left. Show more lists
 * the rest of the day.
 */
export function ComingUpSection({
  meetings,
  now,
  onOpenMeeting,
  onShowMore,
}: {
  meetings: TodaysMeeting[];
  now: Date;
  onOpenMeeting: (meeting: TodaysMeeting) => void;
  onShowMore: () => void;
}) {
  const next = meetings[0];
  return (
    <View testID="coming-up-section">
      <View className="flex-row items-center justify-between px-4 pb-1.5 pt-5">
        <Text className="text-[13px] uppercase tracking-wider text-secondaryLabel">Coming up</Text>
        {meetings.length > 1 ? (
          <Pressable
            testID="coming-up-show-more"
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              safeHaptics('selection');
              onShowMore();
            }}
            className="flex-row items-center gap-0.5"
          >
            <Text className="text-[14px] text-link">Show more</Text>
            <SystemIcon name="chevron.right" mdName="ChevronRight" size={11} color="link" />
          </Pressable>
        ) : null}
      </View>
      {next ? (
        <NextMeetingCard meeting={next} now={now} onPress={() => onOpenMeeting(next)} />
      ) : (
        <BreakCard />
      )}
    </View>
  );
}
