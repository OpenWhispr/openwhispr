import { type ReactNode } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  View,
  type ViewStyle,
} from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { useSheetDragToDismiss } from '@/hooks/useSheetDragToDismiss';

const SHEET_RADIUS = 28;
// Gap below the safe-area inset, leaving a sliver of the dimmed screen above the
// sheet — the native "large detent" look.
const SHEET_TOP_PEEK = 8;
// Breathing room between the primary button and the keyboard's top edge.
const BUTTON_KEYBOARD_GAP = 10;

const SUBMIT_SHADOW: ViewStyle = {
  shadowColor: '#3466E2',
  shadowOpacity: 0.3,
  shadowRadius: 12,
  shadowOffset: { width: 0, height: 6 },
  elevation: 4,
};

type FormSheetProps = {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  title: string;
  subtitle?: string;
  submitLabel: string;
  canSubmit: boolean;
  onSubmit: () => void;
  /** Disables drag-to-dismiss, backdrop tap, hardware back, and Close button (e.g. while importing). */
  dismissible?: boolean;
  /** Renders an inline spinner next to `submitLabel`. */
  isSubmitting?: boolean;
  // Optional recessed action shown beneath the primary button (e.g. Delete).
  destructiveAction?: { label: string; onPress: () => void };
  children: ReactNode;
};

/**
 * Full-height bottom sheet for short input forms. The sheet background is pinned
 * to the bottom of the screen so it fills the area behind the keyboard (no gaps
 * at the keyboard's top corners), while only the content is lifted by the live
 * keyboard height — keeping the primary button docked just above the keyboard.
 * The grabber/header can be dragged down to dismiss. Provides the glass close
 * button and gradient-glass primary action; callers supply the form body.
 */
export function FormSheet({
  visible,
  onClose,
  onDismiss,
  title,
  subtitle,
  submitLabel,
  canSubmit,
  onSubmit,
  dismissible = true,
  isSubmitting = false,
  destructiveAction,
  children,
}: FormSheetProps) {
  const insets = useSafeAreaInsets();
  // A wide window (the iPhone Duo's inner display sideways, an iPad) gets a centred sheet rather
  // than one stretched edge to edge, and the sheet stays out of the side safe areas (the Duo's
  // outer display keeps its status cluster in a column down the right edge).
  const columnInset = useReadableInset();
  const keyboardHeight = useKeyboardHeight(visible);
  const handleDismiss = () => {
    if (dismissible) onClose();
  };
  const { dragGesture, sheetStyle } = useSheetDragToDismiss(visible, handleDismiss, dismissible);

  const bottomPad =
    keyboardHeight > 0 ? keyboardHeight + BUTTON_KEYBOARD_GAP : Math.max(insets.bottom, 16);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={handleDismiss}
      onDismiss={onDismiss}
      statusBarTranslucent
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Pressable
          accessibilityLabel="Dismiss"
          accessibilityElementsHidden={!dismissible}
          importantForAccessibility={dismissible ? 'auto' : 'no'}
          disabled={!dismissible}
          onPress={handleDismiss}
          className="absolute inset-0 bg-black/40"
        />

        <Animated.View
          style={[
            {
              position: 'absolute',
              left: insets.left + columnInset,
              right: insets.right + columnInset,
              bottom: 0,
              top: insets.top + SHEET_TOP_PEEK,
              borderTopLeftRadius: SHEET_RADIUS,
              borderTopRightRadius: SHEET_RADIUS,
              borderCurve: 'continuous',
            },
            sheetStyle,
          ]}
          className="bg-systemBackground"
        >
          <View style={{ flex: 1, paddingBottom: bottomPad }} className="px-5 pt-3.5">
            <GestureDetector gesture={dragGesture}>
              <View>
                <View className="mb-2 self-center h-1.5 w-9 rounded-full bg-quaternaryLabel" />
                <View className="flex-row items-start justify-between">
                  <View className="flex-1 pr-3">
                    <Text accessibilityRole="header" className="text-[24px] font-bold text-label">
                      {title}
                    </Text>
                    {subtitle ? (
                      <Text className="mt-1.5 text-[15px] leading-[21px] text-secondaryLabel">
                        {subtitle}
                      </Text>
                    ) : null}
                  </View>
                  <GlassIconButton
                    onPress={handleDismiss}
                    disabled={!dismissible}
                    accessibilityLabel="Close"
                    size={30}
                  >
                    <SystemIcon name="xmark" mdName="X" size={13} color="secondaryLabel" />
                  </GlassIconButton>
                </View>
              </View>
            </GestureDetector>

            <ScrollView
              className="mt-7 flex-1"
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              showsVerticalScrollIndicator={false}
            >
              {children}
            </ScrollView>

            <Pressable
              onPress={onSubmit}
              disabled={!canSubmit}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit, busy: isSubmitting }}
              style={({ pressed }) => [
                canSubmit ? SUBMIT_SHADOW : null,
                { borderCurve: 'continuous', opacity: pressed && canSubmit ? 0.9 : 1 },
              ]}
              className={`relative h-[52px] flex-row items-center justify-center gap-2 rounded-full ${
                canSubmit ? 'bg-brand' : 'bg-quaternarySystemFill'
              }`}
            >
              {canSubmit ? <GradientGlassSurface /> : null}
              {isSubmitting ? (
                <ActivityIndicator size="small" color={canSubmit ? '#FFFFFF' : undefined} />
              ) : null}
              <Text
                className={`text-[16px] font-semibold ${
                  canSubmit ? 'text-white' : 'text-tertiaryLabel'
                }`}
              >
                {submitLabel}
              </Text>
            </Pressable>

            {destructiveAction ? (
              <Pressable
                onPress={destructiveAction.onPress}
                disabled={isSubmitting}
                accessibilityRole="button"
                accessibilityState={{ disabled: isSubmitting }}
                style={({ pressed }) => ({
                  opacity: isSubmitting ? 0.4 : pressed ? 0.6 : 1,
                })}
                className="mt-2.5 h-11 items-center justify-center"
              >
                <Text className="text-[16px] font-semibold text-systemRed">
                  {destructiveAction.label}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}
