import type React from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Text } from '@/components/ui/Text';

export function CapturePausedPermissionBanner({
  onContinue,
}: {
  onContinue: () => void;
}): React.JSX.Element {
  // Keep Stop in place even when large accessibility text needs to scroll.
  return (
    <ScrollView
      className="mb-3 max-h-[160px] grow-0 rounded-xl border border-separator bg-secondarySystemGroupedBackground"
      alwaysBounceVertical={false}
      scrollsToTop={false}
    >
      <View className="flex-row items-center gap-3 p-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-[15px] font-semibold text-label">Know when recording pauses</Text>
          <Text className="text-[13px] leading-[18px] text-secondaryLabel">
            A phone call or another app can pause a meeting recording. OpenWhispr can notify you so
            you can resume it.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Continue to notification permissions"
          accessibilityHint="Asks iOS to allow notifications when recording pauses"
          className="min-h-[44px] max-w-[40%] justify-center rounded-full bg-tertiarySystemFill px-3 active:opacity-70"
          onPress={onContinue}
        >
          <Text className="text-center text-[15px] font-semibold text-link">Continue</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
