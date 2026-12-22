import React from 'react';
import { AccessibilityInfo, Animated, Pressable } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import { usePopScale, usePressScale } from '../useMotion';

function PressTarget({ disabled = false }: { disabled?: boolean }) {
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({
    pressedScale: 0.95,
    disabled,
  });
  return (
    <Pressable testID="press-target" onPressIn={handlePressIn} onPressOut={handlePressOut}>
      <Animated.View testID="animated-child" style={scaleStyle} />
    </Pressable>
  );
}

function PopTarget({ copied }: { copied: boolean }) {
  const popStyle = usePopScale(copied);
  return <Animated.View testID="pop-child" style={popStyle} />;
}

describe('useMotion', () => {
  beforeEach(() => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest
      .spyOn(AccessibilityInfo, 'addEventListener')
      .mockReturnValue({ remove: jest.fn() } as unknown as ReturnType<
        typeof AccessibilityInfo.addEventListener
      >);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('triggers spring scale on pressIn and restores on pressOut when enabled', () => {
    const springSpy = jest.spyOn(Animated, 'spring');
    const { getByTestId } = render(<PressTarget />);

    fireEvent(getByTestId('press-target'), 'pressIn');
    fireEvent(getByTestId('press-target'), 'pressOut');

    expect(springSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ toValue: 0.95, useNativeDriver: true }),
    );
    expect(springSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ toValue: 1, useNativeDriver: true }),
    );
  });

  it('skips pressIn spring when disabled', () => {
    const springSpy = jest.spyOn(Animated, 'spring');
    const { getByTestId } = render(<PressTarget disabled />);

    fireEvent(getByTestId('press-target'), 'pressIn');
    expect(springSpy).not.toHaveBeenCalled();
  });

  it('pops on false-to-true transition in usePopScale', () => {
    const springSpy = jest.spyOn(Animated, 'spring');
    const { rerender } = render(<PopTarget copied={false} />);
    expect(springSpy).not.toHaveBeenCalled();

    rerender(<PopTarget copied />);
    expect(springSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ toValue: 1, useNativeDriver: true }),
    );
  });
});
