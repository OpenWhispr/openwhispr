import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, type GestureResponderEvent } from 'react-native';

export type ScaleTransformStyle = { transform: { scale: Animated.Value }[] };

/**
 * Shared native-driver spring presets tuned for crisp, responsive iOS feel
 * without rubbery bounce.
 */
export const SPRING_SNAPPY = {
  tension: 340,
  friction: 24,
  useNativeDriver: true,
} as const;

export const SPRING_INDICATOR = {
  tension: 280,
  friction: 26,
  useNativeDriver: true,
} as const;

export const SPRING_GENTLE = {
  tension: 220,
  friction: 22,
  useNativeDriver: true,
} as const;

// Shared module-level subscription so every animated control doesn't register
// its own native AccessibilityInfo listener or race an older initial query.
let reduceMotionValue = false;
let reduceMotionInitialized = false;
let reduceMotionEventSeen = false;
const reduceMotionListeners = new Set<(value: boolean) => void>();

function notifyReduceMotion(next: boolean): void {
  if (next === reduceMotionValue) return;
  reduceMotionValue = next;
  for (const listener of reduceMotionListeners) {
    listener(next);
  }
}

function ensureReduceMotionSubscription(): void {
  if (reduceMotionInitialized) return;
  reduceMotionInitialized = true;

  AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
    reduceMotionEventSeen = true;
    notifyReduceMotion(Boolean(enabled));
  });

  AccessibilityInfo.isReduceMotionEnabled?.()
    ?.then((enabled) => {
      if (!reduceMotionEventSeen) {
        notifyReduceMotion(Boolean(enabled));
      }
    })
    .catch(() => undefined);
}

/**
 * Tracks the OS "Reduce Motion" accessibility preference using React Native's
 * built-in AccessibilityInfo API (safe in Jest without Reanimated mocks).
 */
export function useReducedMotionFlag(): boolean {
  const [reduced, setReduced] = useState<boolean>(reduceMotionValue);

  useEffect(() => {
    ensureReduceMotionSubscription();
    if (reduceMotionValue !== reduced) {
      setReduced(reduceMotionValue);
    }
    const listener = (next: boolean) => setReduced(next);
    reduceMotionListeners.add(listener);
    return () => {
      reduceMotionListeners.delete(listener);
    };
  }, [reduced]);

  return reduced;
}

/**
 * Subtle tactile press-scale spring for buttons, hero cards, and chips.
 * Runs entirely on the native UI thread and degrades to a no-op under Reduce Motion.
 */
export function usePressScale({
  pressedScale = 0.97,
  disabled = false,
  onPressIn,
  onPressOut,
}: {
  pressedScale?: number;
  disabled?: boolean;
  onPressIn?: ((event: GestureResponderEvent) => void) | null;
  onPressOut?: ((event: GestureResponderEvent) => void) | null;
} = {}): {
  scaleStyle: ScaleTransformStyle;
  handlePressIn: (event: GestureResponderEvent) => void;
  handlePressOut: (event: GestureResponderEvent) => void;
} {
  const reducedMotion = useReducedMotionFlag();
  const scale = useRef(new Animated.Value(1)).current;

  const animateTo = useCallback(
    (toValue: number) => {
      if (reducedMotion) {
        scale.setValue(1);
        return;
      }
      Animated.spring(scale, {
        toValue,
        ...SPRING_SNAPPY,
      }).start();
    },
    [reducedMotion, scale],
  );

  useEffect(() => {
    if (disabled || reducedMotion) {
      scale.setValue(1);
    }
  }, [disabled, reducedMotion, scale]);

  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      if (!disabled) animateTo(pressedScale);
      onPressIn?.(event);
    },
    [animateTo, disabled, onPressIn, pressedScale],
  );

  const handlePressOut = useCallback(
    (event: GestureResponderEvent) => {
      if (!disabled) animateTo(1);
      onPressOut?.(event);
    },
    [animateTo, disabled, onPressOut],
  );

  return {
    scaleStyle: { transform: [{ scale }] },
    handlePressIn,
    handlePressOut,
  };
}

/**
 * Plays a brief celebratory pop (0.72 → 1) whenever `trigger` flips to true
 * (e.g. "Copied" checkmark feedback).
 */
export function usePopScale(trigger: boolean): ScaleTransformStyle {
  const reducedMotion = useReducedMotionFlag();
  const scale = useRef(new Animated.Value(1)).current;
  const prevTrigger = useRef(trigger);

  useEffect(() => {
    const justActivated = trigger && !prevTrigger.current;
    prevTrigger.current = trigger;
    if (reducedMotion) {
      scale.setValue(1);
      return;
    }
    if (!justActivated) return;
    scale.setValue(0.72);
    Animated.spring(scale, {
      toValue: 1,
      tension: 320,
      friction: 16,
      useNativeDriver: true,
    }).start();
  }, [reducedMotion, scale, trigger]);

  return { transform: [{ scale }] };
}
