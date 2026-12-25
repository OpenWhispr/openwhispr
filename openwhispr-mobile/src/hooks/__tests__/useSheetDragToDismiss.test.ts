import React from 'react';
import { render } from '@testing-library/react-native';
import { shouldDismissSheetDrag, useSheetDragToDismiss } from '../useSheetDragToDismiss';

const mockSharedValues: { value: number }[] = [];
type PanUpdateHandler = (event: { translationY: number }) => void;
type PanEndHandler = (event: { translationY: number; velocityY: number }, success: boolean) => void;
type PanFinalizeHandler = (event: unknown, success: boolean) => void;
const mockGestureState: {
  enabled?: boolean;
  onUpdate?: PanUpdateHandler;
  onEnd?: PanEndHandler;
  onFinalize?: PanFinalizeHandler;
} = {};
let mockWithTimingFinished = true;
const mockWithTiming = jest.fn(
  (target: number, _config: unknown, onFinish?: (finished: boolean) => void) => {
    onFinish?.(mockWithTimingFinished);
    return target;
  },
);
const getCapturedOnUpdate = (): PanUpdateHandler | undefined => mockGestureState.onUpdate;
const getCapturedOnEnd = (): PanEndHandler | undefined => mockGestureState.onEnd;
const getCapturedOnFinalize = (): PanFinalizeHandler | undefined => mockGestureState.onFinalize;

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
    withTiming: (target: number, config: unknown, onFinish?: (finished: boolean) => void) =>
      mockWithTiming(target, config, onFinish),
    withSpring: (target: number) => target,
    runOnJS: <Args extends unknown[]>(fn: (...args: Args) => void) => fn,
  };
});
jest.mock('react-native-gesture-handler', () => {
  const gesture: Record<string, unknown> = {};
  gesture.enabled = (isEnabled: boolean) => {
    mockGestureState.enabled = isEnabled;
    return gesture;
  };
  gesture.activeOffsetY = () => gesture;
  gesture.onUpdate = (cb: PanUpdateHandler) => {
    mockGestureState.onUpdate = cb;
    return gesture;
  };
  gesture.onEnd = (cb: PanEndHandler) => {
    mockGestureState.onEnd = cb;
    return gesture;
  };
  gesture.onFinalize = (cb: PanFinalizeHandler) => {
    mockGestureState.onFinalize = cb;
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
    onEnd({ translationY: 160, velocityY: 100 }, true);

    expect(mockSharedValues[0].value).toBe(951);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  } finally {
    dimensions.mockRestore();
  }
});

it('springs translateY back to 0 when enabled flips to false mid-drag', () => {
  mockSharedValues.length = 0;
  mockGestureState.enabled = undefined;
  mockGestureState.onUpdate = undefined;
  mockGestureState.onEnd = undefined;
  const onDismiss = jest.fn();

  function Harness({ visible, enabled }: { visible: boolean; enabled: boolean }) {
    useSheetDragToDismiss(visible, onDismiss, enabled);
    return null;
  }

  const { rerender } = render(React.createElement(Harness, { visible: true, enabled: true }));
  expect(mockGestureState.enabled).toBe(true);

  const onUpdate = getCapturedOnUpdate();
  if (!onUpdate) throw new Error('expected pan gesture onUpdate callback');
  onUpdate({ translationY: 85 });
  expect(mockSharedValues[0].value).toBe(85);

  rerender(React.createElement(Harness, { visible: true, enabled: false }));
  expect(mockGestureState.enabled).toBe(false);
  expect(mockSharedValues[0].value).toBe(0);

  const onEnd = getCapturedOnEnd();
  if (!onEnd) throw new Error('expected pan gesture onEnd callback');
  onEnd({ translationY: 200, velocityY: 1200 }, true);
  expect(onDismiss).not.toHaveBeenCalled();
});

it('does not invoke onClose when the dismiss timing animation is cancelled (finished=false)', () => {
  mockSharedValues.length = 0;
  mockGestureState.onEnd = undefined;
  mockWithTimingFinished = false;
  const onDismiss = jest.fn();

  function Harness() {
    useSheetDragToDismiss(true, onDismiss, true);
    return null;
  }

  try {
    render(React.createElement(Harness));
    const onEnd = getCapturedOnEnd();
    if (!onEnd) throw new Error('expected pan gesture onEnd callback');
    onEnd({ translationY: 200, velocityY: 100 }, true);
    expect(onDismiss).not.toHaveBeenCalled();
  } finally {
    mockWithTimingFinished = true;
  }
});

it('springs translateY back to 0 when the gesture finalizes without succeeding (e.g. OS interruption)', () => {
  mockSharedValues.length = 0;
  mockGestureState.onUpdate = undefined;
  mockGestureState.onFinalize = undefined;
  const onDismiss = jest.fn();

  function Harness() {
    useSheetDragToDismiss(true, onDismiss, true);
    return null;
  }

  render(React.createElement(Harness));
  const onUpdate = getCapturedOnUpdate();
  const onFinalize = getCapturedOnFinalize();
  if (!onUpdate || !onFinalize) throw new Error('expected pan gesture callbacks');

  onUpdate({ translationY: 75 });
  expect(mockSharedValues[0].value).toBe(75);

  onFinalize({}, false);
  expect(mockSharedValues[0].value).toBe(0);
  expect(onDismiss).not.toHaveBeenCalled();
});

it('does not trigger dismiss timing or onClose when onEnd fires with success=false', () => {
  mockSharedValues.length = 0;
  mockGestureState.onEnd = undefined;
  mockWithTiming.mockClear();
  const onDismiss = jest.fn();

  function Harness() {
    useSheetDragToDismiss(true, onDismiss, true);
    return null;
  }

  render(React.createElement(Harness));
  const onEnd = getCapturedOnEnd();
  if (!onEnd) throw new Error('expected pan gesture onEnd callback');

  onEnd({ translationY: 200, velocityY: 1200 }, false);

  expect(mockWithTiming).not.toHaveBeenCalled();
  expect(onDismiss).not.toHaveBeenCalled();
});
