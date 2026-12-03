import { ActivityIndicator, Modal, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { GoogleMark } from '@/components/ui/GoogleMark';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';
import { useGoogleCalendarConnect } from '@/hooks/useGoogleCalendarConnect';

const POINTS = [
  { icon: 'calendar', mdIcon: 'Calendar', text: 'Upcoming meetings at the top of Notes' },
  { icon: 'person.2', mdIcon: 'Users', text: 'Titles and attendees filled in for you' },
  { icon: 'lock', mdIcon: 'Lock', text: 'Read-only. We never change your calendar.' },
] as const;

/**
 * What connecting Google Calendar gets you, and the button that does it. Runs the same sign-in as
 * Settings → Google Calendar and closes once an account is connected.
 */
export function GoogleCalendarConnectSheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const columnInset = useReadableInset();
  const { connect, isConnecting } = useGoogleCalendarConnect();

  const handleContinue = async () => {
    if (isConnecting) return;
    if (await connect()) onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <Pressable
        accessibilityLabel="Dismiss"
        onPress={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <View
        accessibilityViewIsModal
        style={{
          position: 'absolute',
          bottom: 0,
          left: insets.left + columnInset,
          right: insets.right + columnInset,
          paddingBottom: Math.max(insets.bottom, 16) + 8,
          borderTopLeftRadius: 30,
          borderTopRightRadius: 30,
          borderCurve: 'continuous',
        }}
        className="items-center bg-secondarySystemGroupedBackground px-5 pt-2.5"
      >
        <View className="h-1.5 w-9 rounded-full bg-quaternaryLabel" />
        <View className="absolute right-3.5 top-3.5">
          <GlassIconButton onPress={onClose} accessibilityLabel="Close">
            <SystemIcon name="xmark" mdName="X" size={13} color="label" />
          </GlassIconButton>
        </View>

        <View
          style={{
            borderCurve: 'continuous',
            shadowColor: '#000000',
            shadowOpacity: 0.08,
            shadowRadius: 14,
            shadowOffset: { width: 0, height: 4 },
          }}
          className="mt-[26px] h-[72px] w-[72px] items-center justify-center rounded-[22px] border border-separator/50 bg-secondarySystemGroupedBackground"
        >
          <GoogleMark size={36} />
        </View>
        <Text
          accessibilityRole="header"
          className="mt-[18px] text-center text-[24px] font-bold tracking-tight text-label"
        >
          Connect Google Calendar
        </Text>
        <Text className="mt-1.5 text-center text-[15px] leading-[21px] text-secondaryLabel">
          Your meetings show up on Notes, ready to record.
        </Text>

        <View className="mt-[22px] gap-3.5 self-stretch">
          {POINTS.map((point) => (
            <View key={point.text} className="flex-row items-center gap-3">
              <View
                style={{ borderCurve: 'continuous' }}
                className="h-9 w-9 items-center justify-center rounded-[10px] bg-link/10"
              >
                <SystemIcon name={point.icon} mdName={point.mdIcon} size={17} color="brand" />
              </View>
              <Text className="min-w-0 flex-1 text-[15px] text-label">{point.text}</Text>
            </View>
          ))}
        </View>

        <Pressable
          testID="google-calendar-continue"
          accessibilityRole="button"
          accessibilityState={{ busy: isConnecting }}
          onPress={handleContinue}
          disabled={isConnecting}
          style={({ pressed }) => ({ borderCurve: 'continuous', opacity: pressed ? 0.85 : 1 })}
          className="mt-[26px] h-[52px] flex-row items-center justify-center gap-2.5 self-stretch rounded-[14px] bg-[#111113]"
        >
          {isConnecting ? (
            <ActivityIndicator color="#FFFFFF" />
          ) : (
            <>
              <View className="h-6 w-6 items-center justify-center rounded-full bg-white">
                <GoogleMark size={15} />
              </View>
              <Text className="text-[16px] font-semibold text-white">Continue with Google</Text>
            </>
          )}
        </Pressable>
      </View>
    </Modal>
  );
}
