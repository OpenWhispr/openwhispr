import type { ReactElement } from 'react';
import { Linking, Modal, Pressable, View } from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { Button } from '@/components/ui/Button';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';
import { useSheetDragToDismiss } from '@/hooks/useSheetDragToDismiss';

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Fires once the sheet has fully gone, the first moment iOS will accept a focus request again. */
  onDismissed: () => void;
  /** Lets users with a hardware keyboard or who prefer in-app recording skip keyboard setup. */
  onSkip?: () => void | Promise<unknown>;
}

const FIXES: { problem: string; fix: string }[] = [
  {
    problem: 'Not in the list?',
    fix: 'Turn on OpenWhispr in Settings → Keyboards, then come back.',
  },
  {
    problem: 'Can’t find the globe?',
    fix: 'It’s below the letters, bottom left. If you see 😀 instead, press and hold that.',
  },
  {
    problem: 'Switched but nothing happened?',
    fix: 'Turn on Allow Full Access in Settings → Keyboards.',
  },
  {
    problem: 'Using a hardware keyboard?',
    fix: 'You can skip this for now and dictate in the app.',
  },
];

export function KeyboardSwitchHelpSheet({
  visible,
  onClose,
  onDismissed,
  onSkip,
}: Props): ReactElement {
  const insets = useSafeAreaInsets();
  const columnInset = useReadableInset();
  const { dragGesture, sheetStyle } = useSheetDragToDismiss(visible, onClose);
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      onDismiss={onDismissed}
    >
      <GestureHandlerRootView className="flex-1">
        <Pressable
          accessibilityLabel="Dismiss"
          onPress={onClose}
          className="absolute inset-0 bg-black/40"
        />
        <GestureDetector gesture={dragGesture}>
          <Animated.View
            style={[
              { left: insets.left + columnInset, right: insets.right + columnInset },
              sheetStyle,
            ]}
            className="absolute bottom-0 rounded-t-3xl bg-systemBackground px-6 pb-8 pt-3"
          >
            <View className="mb-4 h-1 w-9 self-center rounded-full bg-separator" />
            <Text accessibilityRole="header" className="text-[22px] font-bold text-label">
              Can’t switch to OpenWhispr?
            </Text>

            <View className="mt-4 gap-3">
              {FIXES.map(({ problem, fix }) => (
                <Text key={problem} className="text-[15px] leading-[21px] text-secondaryLabel">
                  <Text className="font-semibold text-label">{problem}</Text> {fix}
                </Text>
              ))}
            </View>

            <View className="mt-6">
              <Button onPress={() => Linking.openSettings()} size="lg">
                Open Settings
              </Button>
              <View className="mt-3 flex-row items-center justify-center gap-6">
                <Pressable
                  onPress={onClose}
                  className="items-center py-2"
                  accessibilityRole="button"
                >
                  <Text className="text-[15px] font-medium text-secondaryLabel">Close</Text>
                </Pressable>
                {onSkip ? (
                  <Pressable
                    onPress={() => {
                      onClose();
                      void onSkip();
                    }}
                    className="items-center py-2"
                    accessibilityRole="button"
                  >
                    <Text className="text-[15px] font-semibold text-primary">Skip for now</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </Animated.View>
        </GestureDetector>
      </GestureHandlerRootView>
    </Modal>
  );
}
