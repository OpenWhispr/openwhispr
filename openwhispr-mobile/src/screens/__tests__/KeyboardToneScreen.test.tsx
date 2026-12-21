import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import { KeyboardToneSettings } from '../KeyboardToneScreen';

const mockSetKeyboardTone = jest.fn();

jest.mock('@/lib/keyboardToneSync', () => ({
  setKeyboardTone: (...args: unknown[]) => mockSetKeyboardTone(...args),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (
    selector: (s: { config: { keyboardTone: string; cleanupEnabled: boolean } }) => unknown,
  ) => selector({ config: { keyboardTone: 'default', cleanupEnabled: true } }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (s: { activeMode: string }) => unknown) =>
    selector({ activeMode: 'cloud' }),
}));
jest.mock('@/store/useCustomPromptsStore', () => ({
  useCustomPromptsStore: (selector: (s: { customPrompts: { cleanup: string } }) => unknown) =>
    selector({ customPrompts: { cleanup: '' } }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));

describe('KeyboardToneSettings', () => {
  beforeEach(() => {
    mockSetKeyboardTone.mockReset();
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

  it('updates the live OpenWhispr writes preview and saves tone when a slider stop is tapped', () => {
    const { getByTestId } = render(<KeyboardToneSettings showPreview />);

    expect(getByTestId('tone-preview-written').props.children).toBe(
      "Hey, can we move the design sync to Thursday? I'll send the agenda tonight.",
    );

    fireEvent.press(getByTestId('tone-stop-very_casual'));

    expect(getByTestId('tone-preview-written').props.children).toBe(
      "hey can we push design sync to thursday? i'll send the agenda tonight",
    );
    expect(mockSetKeyboardTone).toHaveBeenCalledWith('very_casual');

    fireEvent.press(getByTestId('tone-stop-formal'));

    expect(getByTestId('tone-preview-written').props.children).toBe(
      'Hello, would it be possible to move the design sync to Thursday? I will send the agenda this evening.',
    );
    expect(mockSetKeyboardTone).toHaveBeenCalledWith('formal');
  });

  it('supports VoiceOver adjustable increment/decrement actions on the slider', () => {
    const { getByTestId } = render(<KeyboardToneSettings showPreview />);
    const slider = getByTestId('tone-slider');

    fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(mockSetKeyboardTone).toHaveBeenLastCalledWith('casual');

    fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(mockSetKeyboardTone).toHaveBeenLastCalledWith('default');
  });
});
