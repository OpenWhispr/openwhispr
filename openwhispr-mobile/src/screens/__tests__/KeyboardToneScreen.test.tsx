import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockSetKeyboardTone = jest.fn();
const mockSafeHaptics = jest.fn();

let mockConfig: { keyboardTone?: string; cleanupEnabled?: boolean } = {
  keyboardTone: 'default',
  cleanupEnabled: true,
};
let mockActiveMode: 'cloud' | 'local' | 'providers' = 'cloud';
let mockCustomCleanupPrompt = '';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/SettingsScreen', () => ({
  SettingsScreen: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: { config: typeof mockConfig }) => unknown) =>
    selector({ config: mockConfig }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (s: { activeMode: typeof mockActiveMode }) => unknown) =>
    selector({ activeMode: mockActiveMode }),
}));
jest.mock('@/store/useCustomPromptsStore', () => ({
  useCustomPromptsStore: (selector: (s: { customPrompts: { cleanup: string } }) => unknown) =>
    selector({ customPrompts: { cleanup: mockCustomCleanupPrompt } }),
}));
jest.mock('@/lib/keyboardToneSync', () => ({
  setKeyboardTone: (tone: string) => mockSetKeyboardTone(tone),
}));
jest.mock('@/lib/utils', () => ({
  safeHaptics: (style: string) => mockSafeHaptics(style),
}));

import KeyboardToneScreen, { KeyboardToneSettings, SLIDER_TONE_ORDER } from '../KeyboardToneScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { keyboardTone: 'default', cleanupEnabled: true };
  mockActiveMode = 'cloud';
  mockCustomCleanupPrompt = '';
});

describe('KeyboardToneScreen', () => {
  it('orders tones from Very Casual through Formal to Excited', () => {
    expect(SLIDER_TONE_ORDER).toEqual(['very_casual', 'casual', 'default', 'formal', 'excited']);
  });

  it('renders the live chat-bubble preview and commits on detent tap', () => {
    render(<KeyboardToneScreen />);

    expect(screen.getByTestId('tone-active-label').props.children).toBe('Default');
    expect(screen.getByTestId('tone-preview-written').props.children).toContain(
      "Hey! I told Sam I'm running late",
    );

    fireEvent.press(screen.getByTestId('tone-stop-formal'));

    expect(mockSafeHaptics).toHaveBeenCalledWith('selection');
    expect(mockSetKeyboardTone).toHaveBeenCalledWith('formal');
    expect(screen.getByTestId('tone-active-label').props.children).toBe('Formal');
    expect(screen.getByTestId('tone-preview-written').props.children).toContain(
      'I will arrive by eight.',
    );
  });

  it('supports VoiceOver adjustable increment and decrement actions', () => {
    render(<KeyboardToneSettings />);
    const slider = screen.getByTestId('tone-slider');

    // default is index 2 -> increment goes to index 3 (formal)
    fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(mockSetKeyboardTone).toHaveBeenLastCalledWith('formal');

    // decrement goes back to index 2 (default)
    fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(mockSetKeyboardTone).toHaveBeenLastCalledWith('default');
  });

  it('shows a notice when Local mode or cleanup-off disables tone', () => {
    mockActiveMode = 'local';
    render(<KeyboardToneSettings />);
    expect(
      screen.getByText(
        'Tone requires Cloud mode with Text Cleanup turned on. Your choice is saved.',
      ),
    ).toBeTruthy();
  });

  it('shows a notice when a custom cleanup prompt overrides tone', () => {
    mockCustomCleanupPrompt = 'Rewrite everything as haiku.';
    render(<KeyboardToneSettings />);
    expect(screen.getByText(/custom cleanup prompt/i)).toBeTruthy();
  });
});
