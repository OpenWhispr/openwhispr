import { useEffect, useRef } from 'react';
import { useWindowDimensions } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

// Drag distance / fling velocity past which a downward pull dismisses the sheet.
const DISMISS_DISTANCE = 110;
const DISMISS_VELOCITY = 800;

export function shouldDismissSheetDrag(translationY: number, velocityY: number): boolean {
  'worklet';
  return translationY > DISMISS_DISTANCE || velocityY > DISMISS_VELOCITY;
}

/**
 * Pull-down-to-dismiss for a bottom sheet: attach `dragGesture` to the draggable area with a
 * GestureDetector and `sheetStyle` to the sheet. A short pull springs back; a long pull or a fling
 * slides the sheet away and then calls `onClose`.
 */
export function useSheetDragToDismiss(
  visible: boolean,
  onClose: () => void,
  enabled = true,
): {
  dragGesture: ReturnType<typeof Gesture.Pan>;
  sheetStyle: ReturnType<typeof useAnimatedStyle>;
} {
  const translateY = useSharedValue(0);
  const wasEnabledRef = useRef(enabled);
  // Read live: the window resizes when an iPhone Duo folds or unfolds, and in iPad multitasking.
  const { height: windowHeight } = useWindowDimensions();

  useEffect(() => {
    if (visible) translateY.value = 0;
  }, [visible, translateY]);

  useEffect(() => {
    const wasEnabled = wasEnabledRef.current;
    wasEnabledRef.current = enabled;
    if (visible && wasEnabled && !enabled) {
      translateY.value = withSpring(0, { damping: 20, stiffness: 220 });
    }
  }, [enabled, visible, translateY]);

  const dragGesture = Gesture.Pan()
    .enabled(enabled)
    .activeOffsetY(10)
    .onUpdate((event) => {
      if (!enabled) return;
      translateY.value = Math.max(0, event.translationY);
    })
    .onEnd((event, success) => {
      if (!enabled || !success) return;
      if (shouldDismissSheetDrag(event.translationY, event.velocityY)) {
        translateY.value = withTiming(windowHeight, { duration: 200 }, (finished) => {
          if (finished) {
            runOnJS(onClose)();
          }
        });
      } else {
        translateY.value = withSpring(0, { damping: 20, stiffness: 220 });
      }
    })
    .onFinalize((_, success) => {
      if (!success) {
        translateY.value = withSpring(0, { damping: 20, stiffness: 220 });
      }
    });

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  return { dragGesture, sheetStyle };
}
