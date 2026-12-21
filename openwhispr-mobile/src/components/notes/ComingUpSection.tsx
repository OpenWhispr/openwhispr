import { useEffect, useRef } from 'react';
import { Animated, Easing, Pressable, View } from 'react-native';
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
import { CARD_RADIUS, CARD_SHADOW, useCardSurfaceStyle } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';
import { usePressScale, useReducedMotionFlag } from '@/hooks/useMotion';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

function NextMeetingCard({
  meeting,
  now,
  onPress,
}: {
  meeting: TodaysMeeting;
  now: Date;
  onPress: () => void;
}) {
  const { isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({ pressedScale: 0.985 });
  const dotPulse = useRef(new Animated.Value(1)).current;
  const { event } = meeting;
  const title = event.summary?.trim() || DEFAULT_MEETING_TITLE;
  const startsIn = meetingStartsIn(event, now);
  const range = formatMeetingTimeRange(event);
  const attendees = meetingAttendees(event);
  const hasNote = meeting.noteId != null;

  useEffect(() => {
    if (reducedMotion) {
      dotPulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(dotPulse, {
          toValue: 0.35,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(dotPulse, {
          toValue: 1,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [dotPulse, reducedMotion]);

  return (
    <AnimatedPressable
      testID="coming-up-card"
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${startsIn}, ${range}`}
      accessibilityHint={hasNote ? 'Opens its note' : 'Starts a note for it'}
      onPress={onPress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[
        { borderRadius: CARD_RADIUS, borderCurve: 'continuous' },
        !isDark && CARD_SHADOW,
        scaleStyle,
      ]}
      className="bg-surface-primary active:opacity-90"
    >
      <View
        style={{ borderCurve: 'continuous' }}
        className="overflow-hidden rounded-[16px] border border-border-default"
      >
        {/* Calm desktop-aligned brand/surface header band */}
        <View className="flex-row items-center justify-between border-b border-brand-border bg-brand-surface px-4 py-2">
          <View className="flex-row items-center gap-1.5">
            <Animated.View
              style={{ opacity: dotPulse }}
              className="h-1.5 w-1.5 rounded-full bg-brand-solid"
            />
            <Text className="text-[12px] font-semibold text-brand-text">{startsIn}</Text>
          </View>
          <Text
            className="text-[12px] font-medium text-secondaryLabel"
            style={{ fontVariant: ['tabular-nums'] }}
          >
            {range}
          </Text>
        </View>

        <View className="flex-row items-center gap-3 px-4 py-3.5">
          <View className="min-w-0 flex-1 gap-1.5">
            <Text numberOfLines={2} className="text-[16px] font-semibold text-label">
              {title}
            </Text>
            <View className="flex-row items-center gap-2">
              {attendees.length > 0 ? <AttendeeStack participants={attendees} /> : null}
              <Text className="text-[13px] text-secondaryLabel">
                {hasNote ? 'Open prep notes' : 'Tap to prep notes'}
              </Text>
            </View>
          </View>
          <SystemIcon name="chevron.right" mdName="ChevronRight" size={14} color="tertiaryLabel" />
        </View>
      </View>
    </AnimatedPressable>
  );
}

/** What Coming up shows once today's meetings are over. */
function BreakCard() {
  const cardSurfaceStyle = useCardSurfaceStyle();
  return (
    <View
      testID="coming-up-break"
      style={cardSurfaceStyle}
      className="flex-row items-center gap-3.5 p-4"
    >
      <View className="h-11 w-11 items-center justify-center rounded-full border border-brand-border bg-brand-surface">
        <SystemIcon name="cup.and.saucer.fill" mdName="Coffee" size={20} color="brand" />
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
      <View className="flex-row items-center justify-between px-2 pb-1.5 pt-4">
        <Text className="text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel">
          Coming up
        </Text>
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
            <Text className="text-[13px] font-medium text-brand-text">Show more</Text>
            <SystemIcon name="chevron.right" mdName="ChevronRight" size={11} color="brandText" />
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
