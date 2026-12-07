import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { Button } from '@/components/ui/Button';
import { safeHaptics } from '@/lib/utils';
import { CARD_SHADOW } from '@/components/ui/cardShadow';

/** Compact calendar page for today: the month in a red band, the day under it. */
function CalendarTile({ now = new Date() }: { now?: Date }) {
  const month = now.toLocaleDateString(undefined, { month: 'short' }).toUpperCase();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.calendarTile}
      className="h-9 w-8 items-center overflow-hidden rounded-[8px] bg-secondarySystemGroupedBackground"
    >
      <View className="h-[11px] items-center justify-center self-stretch bg-systemRed px-0.5">
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.75}
          className="text-[7px] font-bold tracking-wide text-white"
        >
          {month}
        </Text>
      </View>
      <Text allowFontScaling={false} className="text-[15px] font-bold leading-[24px] text-label">
        {now.getDate()}
      </Text>
    </View>
  );
}

/** Compact action row offering to connect a calendar until one is connected. */
export function CalendarConnectCard({ onConnect, now }: { onConnect: () => void; now?: Date }) {
  const handleConnect = () => {
    safeHaptics('selection');
    onConnect();
  };

  return (
    <Pressable
      testID="calendar-connect-card"
      accessibilityRole="button"
      accessibilityLabel="Connect calendar"
      accessibilityHint="See upcoming meetings"
      onPress={handleConnect}
      style={({ pressed }) => [
        CARD_SHADOW,
        { borderCurve: 'continuous', opacity: pressed ? 0.85 : 1 },
      ]}
      className="flex-row items-center gap-3 rounded-[16px] bg-secondarySystemGroupedBackground px-3.5 py-2.5"
    >
      <CalendarTile now={now} />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-[15px] font-semibold leading-5 text-label">
          Connect calendar
        </Text>
        <Text numberOfLines={1} className="text-[13px] leading-[17px] text-secondaryLabel">
          See upcoming meetings
        </Text>
      </View>
      <Button
        testID="calendar-connect-button"
        size="sm"
        pointerEvents="none"
        accessible={false}
        focusable={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="h-auto min-h-9 shrink-0 px-3.5 py-1.5"
      >
        Connect
      </Button>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  calendarTile: {
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(0, 0, 0, 0.08)',
  },
});
