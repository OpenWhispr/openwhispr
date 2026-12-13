import React from 'react';
import { render } from '@testing-library/react-native';
import { shouldDismissSheetDrag, useSheetDragToDismiss } from '../useSheetDragToDismiss';

const mockSharedValues: { value: number }[] = [];
type PanEndHandler = (event: { translationY: number; velocityY: number }) => void;
const mockGestureState: { onEnd?: PanEndHandler } = {};
const getCapturedOnEnd = (): PanEndHandler | undefined => mockGestureState.onEnd;

jest.mock('react-native-reanimated', () => {
  const ReactMock = require('react');
  return {
    useSharedValue: (initial: number) => {
      const ref = ReactMock.useRef(null as { value: number } | null);
      if (ref.current === null) {
        ref.current = { value: initial };
        mockSharedValues.push(ref.current);
      }
      return ref.current;
    },
    useAnimatedStyle: () => ({}),
    withTiming: (target: number, _config: unknown, onFinish?: (finished: boolean) => void) => {
      onFinish?.(true);
      return target;
    },
    withSpring: (target: number) => target,
    runOnJS: <Args extends unknown[]>(fn: (...args: Args) => void) => fn,
  };
});
jest.mock('react-native-gesture-handler', () => {
  const gesture: Record<string, unknown> = {};
  gesture.activeOffsetY = () => gesture;
  gesture.onUpdate = () => gesture;
  gesture.onEnd = (cb: (event: { translationY: number; velocityY: number }) => void) => {
    mockGestureState.onEnd = cb;
    return gesture;
  };
  return { Gesture: { Pan: () => gesture } };
});

it.each([
  ['a short pull', 60, 200, false],
  ['a pull past the distance', 140, 100, true],
  ['a quick fling', 40, 1200, true],
  ['an upward drag', -200, -1500, false],
])('treats %s as dismiss=%s', (_label, translationY, velocityY, expected) => {
  expect(shouldDismissSheetDrag(translationY, velocityY)).toBe(expected);
});

it('animates dismissal to the updated window height after a live resize', () => {
  mockSharedValues.length = 0;
  mockGestureState.onEnd = undefined;
  const ReactNative = require('react-native');
  const dimensions = jest.spyOn(ReactNative, 'useWindowDimensions');
  const onDismiss = jest.fn();

  function Harness({ visible }: { visible: boolean }) {
    useSheetDragToDismiss(visible, onDismiss);
    return null;
  }

  try {
    dimensions.mockReturnValue({ width: 951, height: 669, scale: 3, fontScale: 1 });
    const { rerender } = render(React.createElement(Harness, { visible: true }));

    dimensions.mockReturnValue({ width: 669, height: 951, scale: 3, fontScale: 1 });
    rerender(React.createElement(Harness, { visible: true }));

    const onEnd = getCapturedOnEnd();
    if (!onEnd) throw new Error('expected pan gesture onEnd callback');
    onEnd({ translationY: 160, velocityY: 100 });

    expect(mockSharedValues[0].value).toBe(951);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  } finally {
    dimensions.mockRestore();
  }
});
