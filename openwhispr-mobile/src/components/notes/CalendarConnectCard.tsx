import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { safeHaptics } from '@/lib/utils';

const CARD_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.06,
  shadowRadius: 8,
  shadowOffset: { width: 0, height: 2 },
  elevation: 2,
};

/** Today on a calendar page: the month in a red band, the day under it. */
function CalendarTile({ now = new Date() }: { now?: Date }) {
  const month = now.toLocaleDateString(undefined, { month: 'short' }).toUpperCase();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ borderCurve: 'continuous' }}
      className="h-[52px] w-12 items-center overflow-hidden rounded-xl border border-separator/50 bg-secondarySystemGroupedBackground"
    >
      <View className="h-[15px] items-center justify-center self-stretch bg-systemRed">
        <Text className="text-[9px] font-bold tracking-wide text-white">{month}</Text>
      </View>
      <Text className="text-[21px] font-bold leading-[34px] text-label">{now.getDate()}</Text>
    </View>
  );
}

/** Notes' offer to connect a calendar, until one is connected or the user dismisses it. */
export function CalendarConnectCard({
  onConnect,
  onDismiss,
}: {
  onConnect: () => void;
  onDismiss: () => void;
}) {
  return (
    <View
      testID="calendar-connect-card"
      accessibilityLabel="Connect your calendar"
      style={[CARD_SHADOW, { borderCurve: 'continuous' }]}
      className="gap-3.5 rounded-[20px] border border-separator/40 bg-secondarySystemGroupedBackground p-4"
    >
      <View className="flex-row items-start gap-3.5 pr-6">
        <CalendarTile />
        <View className="min-w-0 flex-1 gap-[3px]">
          <Text className="text-[17px] font-semibold text-label">Connect your calendar</Text>
          <Text className="text-[14px] leading-5 text-secondaryLabel">
            See your next meetings here and start notes in one tap.
          </Text>
        </View>
      </View>
      <Pressable
        testID="calendar-connect-button"
        accessibilityRole="button"
        onPress={() => {
          safeHaptics('selection');
          onConnect();
        }}
        style={({ pressed }) => ({ borderCurve: 'continuous', opacity: pressed ? 0.9 : 1 })}
        className="relative h-11 items-center justify-center overflow-hidden rounded-xl bg-link"
      >
        <GradientGlassSurface />
        <Text className="text-[15px] font-semibold text-white">Connect calendar</Text>
      </Pressable>
      <Pressable
        testID="calendar-connect-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
        hitSlop={6}
        onPress={() => {
          safeHaptics('light');
          onDismiss();
        }}
        className="absolute right-2 top-2 h-8 w-8 items-center justify-center rounded-full active:opacity-60"
      >
        <SystemIcon name="xmark" mdName="X" size={13} color="tertiaryLabel" />
      </Pressable>
    </View>
  );
}
