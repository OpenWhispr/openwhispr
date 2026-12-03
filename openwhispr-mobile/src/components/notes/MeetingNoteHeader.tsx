import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { AttendeeChip } from '@/components/notes/AttendeeAvatars';
import type { CalendarParticipant } from '@/data/calendarTypes';

/**
 * Under a meeting note's title before it's recorded: when the meeting is and who's invited, then
 * a rule above the notes.
 */
export function MeetingNoteHeader({
  whenLabel,
  attendees,
  onPressAttendees,
}: {
  whenLabel: string | null;
  attendees: CalendarParticipant[];
  onPressAttendees: () => void;
}) {
  return (
    <View testID="meeting-note-header" className="mb-4 gap-3">
      {whenLabel ? (
        <View className="flex-row items-center gap-2">
          <SystemIcon name="calendar" mdName="Calendar" size={15} color="secondaryLabel" />
          <Text className="text-[15px] text-secondaryLabel">{whenLabel}</Text>
        </View>
      ) : null}
      {attendees.length > 0 ? (
        <Pressable
          testID="meeting-note-attendees"
          accessibilityRole="button"
          accessibilityLabel={`Attendees: ${attendees.length}`}
          onPress={onPressAttendees}
          className="flex-row flex-wrap gap-2"
        >
          {attendees.map((participant, index) => (
            <AttendeeChip
              key={participant.email ?? participant.displayName ?? index}
              participant={participant}
            />
          ))}
        </Pressable>
      ) : null}
      <View className="h-px bg-separator/50" />
    </View>
  );
}
