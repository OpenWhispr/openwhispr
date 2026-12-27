import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { Glass } from '@/components/ui/Glass';
import { safeHaptics } from '@/lib/utils';

export const RECORD_CAPSULE_HEIGHT = 50;

/** The bottom capsule of a meeting note that hasn't been recorded. */
export function RecordMeetingCapsule({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      testID="record-meeting-capsule"
      accessibilityRole="button"
      accessibilityLabel="Record meeting"
      onPress={() => {
        safeHaptics('medium');
        onPress();
      }}
      style={{
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.12,
        shadowRadius: 10,
      }}
    >
      <Glass.Interactive
        style={{ height: RECORD_CAPSULE_HEIGHT, borderRadius: RECORD_CAPSULE_HEIGHT / 2 }}
      >
        <View className="flex-1 flex-row items-center justify-center gap-2.5 px-6">
          <View className="h-2.5 w-2.5 rounded-full bg-systemRed" />
          <Text className="text-[17px] font-semibold text-label">Record meeting</Text>
        </View>
      </Glass.Interactive>
    </Pressable>
  );
}
