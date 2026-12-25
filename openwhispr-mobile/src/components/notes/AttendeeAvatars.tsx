import { View } from 'react-native';
import { Text } from '@/components/ui/Text';
import type { CalendarParticipant } from '@/data/calendarTypes';
import { attendeeColor, attendeeInitials, attendeeLabel } from '@/lib/calendar/upcomingMeetings';

/** One person's initials on their colour. */
export function AttendeeAvatar({
  participant,
  size = 24,
  ringed = false,
}: {
  participant: CalendarParticipant;
  size?: number;
  /** A ring in the card colour, so overlapping faces stay apart. */
  ringed?: boolean;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: attendeeColor(participant),
      }}
      className={`items-center justify-center ${ringed ? 'border-2 border-secondarySystemGroupedBackground' : ''}`}
    >
      <Text
        style={{ fontSize: Math.round(size * 0.4) }}
        className="font-semibold text-white"
        maxFontSizeMultiplier={1.2}
      >
        {attendeeInitials(participant)}
      </Text>
    </View>
  );
}

/** Overlapping faces, then "+N" for the rest. */
export function AttendeeStack({
  participants,
  max = 4,
  size = 24,
}: {
  participants: CalendarParticipant[];
  max?: number;
  size?: number;
}) {
  if (participants.length === 0) return null;
  const shown = participants.slice(0, max);
  const rest = participants.length - shown.length;
  const names = participants.map(attendeeLabel).join(', ');
  return (
    <View accessible accessibilityLabel={names} className="flex-row items-center">
      {shown.map((participant, index) => (
        <View
          key={participant.email ?? participant.displayName ?? index}
          style={{ marginLeft: index === 0 ? 0 : -size * 0.3 }}
        >
          <AttendeeAvatar participant={participant} size={size + 4} ringed />
        </View>
      ))}
      {rest > 0 ? (
        <Text className="ml-1.5 text-[13px] font-medium text-secondaryLabel">+{rest}</Text>
      ) : null}
    </View>
  );
}

/** A face and a name, for a meeting note's attendee row. */
export function AttendeeChip({ participant }: { participant: CalendarParticipant }) {
  return (
    <View
      style={{ borderCurve: 'continuous' }}
      className="flex-row items-center gap-1.5 rounded-full bg-tertiarySystemFill py-1 pl-1 pr-2.5"
    >
      <AttendeeAvatar participant={participant} size={24} />
      <Text numberOfLines={1} className="max-w-[160px] text-[14px] text-label">
        {attendeeLabel(participant)}
      </Text>
    </View>
  );
}
