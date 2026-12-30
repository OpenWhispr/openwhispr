import { View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';

const WAVE_BARS = [6, 11, 16, 9, 13, 7];

function WindowDots() {
  return (
    <View className="flex-row gap-1.5">
      <View className="h-2.5 w-2.5 rounded-full bg-systemRed/80" />
      <View className="h-2.5 w-2.5 rounded-full bg-[#FFBD2E]" />
      <View className="h-2.5 w-2.5 rounded-full bg-systemGreen/80" />
    </View>
  );
}

function ListeningPill() {
  return (
    <View
      style={{ borderCurve: 'continuous' }}
      className="flex-row items-center gap-2 self-center rounded-full bg-[#111113] px-3.5 py-2"
    >
      <View className="flex-row items-center gap-[3px]">
        {WAVE_BARS.map((height, index) => (
          <View key={index} style={{ height }} className="w-[3px] rounded-full bg-white" />
        ))}
      </View>
      <Text className="text-[12px] font-semibold text-white">Listening</Text>
    </View>
  );
}

function MeetingNotesCard() {
  const { isDark } = useThemePalette();
  return (
    <View
      style={[{ borderCurve: 'continuous' }, !isDark && CARD_SHADOW]}
      className="absolute bottom-0 right-0 w-[168px] gap-2 rounded-[16px] border border-border-default bg-surface-primary p-3"
    >
      <View className="flex-row items-center gap-1.5">
        <View className="h-2 w-2 rounded-full bg-systemRed" />
        <Text className="flex-1 text-[12px] font-semibold text-label">Meeting notes</Text>
        <Text style={{ fontVariant: ['tabular-nums'] }} className="text-[11px] text-secondaryLabel">
          12:04
        </Text>
      </View>
      {['Sync moves to Thursday', 'Priya shares the agenda', 'Action: book a room'].map((line) => (
        <View key={line} className="flex-row items-start gap-1.5">
          <View className="mt-[6px] h-1 w-1 rounded-full bg-link" />
          <Text className="flex-1 text-[11px] leading-4 text-label">{line}</Text>
        </View>
      ))}
    </View>
  );
}

/**
 * The desktop app at work: a message being dictated with the Listening pill under it, and meeting
 * notes writing themselves beside it. Drawn in views so it follows light and dark mode.
 */
export function DesktopIllustration() {
  const { isDark } = useThemePalette();
  return (
    <View
      testID="desktop-illustration"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className="h-[276px] w-full max-w-[340px] self-center"
    >
      <View
        style={[{ borderRadius: CARD_RADIUS, borderCurve: 'continuous' }, !isDark && CARD_SHADOW]}
        className="mr-10 mt-2 bg-surface-primary"
      >
        <View
          style={{ borderCurve: 'continuous' }}
          className="overflow-hidden rounded-[16px] border border-border-default"
        >
          <View className="flex-row items-center gap-3 border-b border-border-default px-3.5 py-2.5">
            <WindowDots />
            <Text className="text-[12px] font-semibold text-secondaryLabel">New message</Text>
          </View>
          <View className="gap-2 px-3.5 py-3">
            <Text className="text-[12px] text-secondaryLabel">
              To: <Text className="text-[12px] text-label">Priya</Text>
            </Text>
            <Text className="text-[12px] text-secondaryLabel">
              Subject: <Text className="text-[12px] text-label">Thursday</Text>
            </Text>
            <View className="h-px bg-border-default" />
            <Text className="text-[13px] leading-5 text-label">
              Hi Priya, can we move the design sync to Thursday? I&apos;ll send the agenda tonight.
              <Text className="text-[13px] font-semibold text-link">|</Text>
            </Text>
            <View className="pb-1 pt-2">
              <ListeningPill />
            </View>
          </View>
        </View>
      </View>
      <MeetingNotesCard />
    </View>
  );
}
