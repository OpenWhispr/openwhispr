import React, { useState } from 'react';
import { View, StyleSheet, Pressable, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolation,
  Easing,
} from 'react-native-reanimated';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';

/** Slides the row back to rest; call it when the user backs out of a delete. */
export type RestoreRow = () => void;

interface SwipeableCardProps {
  children: React.ReactNode;
  /**
   * Runs once the row has slid off screen. A caller that asks for confirmation
   * must call `restore` if the user cancels, or the row stays hidden.
   */
  onDelete: (restore: RestoreRow) => void;
  /** Optional secondary action shown to the left of Delete on swipe. */
  onMove?: () => void;
  /**
   * When true, renders without its own background or vertical margin — for
   * use as a row inside an already-styled container (e.g. GroupedList).
   */
  inset?: boolean;
  /** Override the card's opaque background (must be opaque so swipe actions stay hidden). */
  cardBackground?: string;
}

const ACTION_WIDTH = 56;

export function SwipeableCard({
  children,
  onDelete,
  onMove,
  inset = false,
  cardBackground,
}: SwipeableCardProps) {
  // Read live: the window resizes when an iPhone Duo folds or unfolds, and in iPad multitasking.
  const { width: windowWidth } = useWindowDimensions();
  const { palette } = useThemePalette();
  const revealWidth = onMove ? ACTION_WIDTH * 2 : ACTION_WIDTH;
  const snapThreshold = -revealWidth * 0.5;

  const translateX = useSharedValue(0);
  const [isRevealed, setIsRevealed] = useState(false);
  const deleteScale = useSharedValue(1);
  const moveScale = useSharedValue(1);

  const updateRevealedState = (revealed: boolean) => {
    setIsRevealed(revealed);
  };

  const panGesture = Gesture.Pan()
    .activeOffsetX([-10, 10])
    .onUpdate((event) => {
      if (event.translationX < 0) {
        if (event.translationX < -revealWidth) {
          const resistance = 0.3;
          const excess = event.translationX + revealWidth;
          translateX.value = -revealWidth + excess * resistance;
        } else {
          translateX.value = event.translationX;
        }
      } else if (isRevealed) {
        translateX.value = Math.max(-revealWidth, event.translationX - revealWidth);
      }
    })
    .onEnd(() => {
      if (translateX.value < snapThreshold) {
        translateX.value = withTiming(-revealWidth, {
          duration: 200,
          easing: Easing.out(Easing.cubic),
        });
        runOnJS(updateRevealedState)(true);
      } else {
        translateX.value = withTiming(0, {
          duration: 200,
          easing: Easing.out(Easing.cubic),
        });
        runOnJS(updateRevealedState)(false);
      }
    });

  const restoreRow: RestoreRow = () => {
    translateX.value = withTiming(0, {
      duration: 200,
      easing: Easing.out(Easing.cubic),
    });
    setIsRevealed(false);
  };

  const requestDelete = () => {
    onDelete(restoreRow);
  };

  const handleDeletePress = () => {
    translateX.value = withTiming(
      -windowWidth,
      { duration: 250, easing: Easing.in(Easing.cubic) },
      () => {
        runOnJS(requestDelete)();
      },
    );
  };

  const handleMovePress = () => {
    if (!onMove) return;
    translateX.value = withTiming(0, {
      duration: 200,
      easing: Easing.out(Easing.cubic),
    });
    updateRevealedState(false);
    onMove();
  };

  const pressIn = (scale: typeof deleteScale) => () => {
    scale.value = withTiming(0.92, { duration: 100, easing: Easing.out(Easing.quad) });
  };

  const pressOut = (scale: typeof deleteScale) => () => {
    scale.value = withTiming(1, { duration: 150, easing: Easing.out(Easing.quad) });
  };

  const animatedStyle = useAnimatedStyle(() => {
    'worklet';
    return { transform: [{ translateX: translateX.value }] };
  });

  const revealStyle = useAnimatedStyle(() => {
    'worklet';
    const opacity = interpolate(
      translateX.value,
      [0, -10, -revealWidth],
      [0, 1, 1],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  const deleteScaleStyle = useAnimatedStyle(() => {
    'worklet';
    return { transform: [{ scale: deleteScale.value }] };
  });

  const moveScaleStyle = useAnimatedStyle(() => {
    'worklet';
    return { transform: [{ scale: moveScale.value }] };
  });

  return (
    <View style={[styles.container, inset && styles.containerInset]}>
      {/* Action icons revealed under the row */}
      <Animated.View style={[styles.actionsContainer, { width: revealWidth }, revealStyle]}>
        {onMove && (
          <Pressable
            onPress={handleMovePress}
            accessibilityRole="button"
            accessibilityLabel="Move"
            onPressIn={pressIn(moveScale)}
            onPressOut={pressOut(moveScale)}
            style={styles.action}
            hitSlop={8}
          >
            <Animated.View style={moveScaleStyle}>
              <SystemIcon name="folder" mdName="FolderInput" size={20} color="brandText" />
            </Animated.View>
          </Pressable>
        )}
        <Pressable
          onPress={handleDeletePress}
          accessibilityRole="button"
          accessibilityLabel="Delete"
          onPressIn={pressIn(deleteScale)}
          onPressOut={pressOut(deleteScale)}
          style={styles.action}
          hitSlop={8}
        >
          <Animated.View style={deleteScaleStyle}>
            <SystemIcon name="trash" mdName="Trash2" size={20} color="systemRed" />
          </Animated.View>
        </Pressable>
      </Animated.View>

      {/* Swipeable Card */}
      <GestureDetector gesture={panGesture}>
        <Animated.View
          style={[
            styles.card,
            {
              backgroundColor:
                cardBackground ?? (inset ? palette.surfacePrimary : palette.surfaceSecondary),
            },
            animatedStyle,
          ]}
        >
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    marginBottom: 4,
    overflow: 'hidden',
  },
  containerInset: {
    marginBottom: 0,
  },
  card: {},
  actionsContainer: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  action: {
    width: ACTION_WIDTH,
    height: '100%',
    justifyContent: 'center',
    alignItems: 'center',
  },
});
