import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
}));
jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GlassIconButton', () => ({
  GlassIconButton: ({ children, onPress }: { children: React.ReactNode; onPress: () => void }) =>
    require('react').createElement(require('react-native').Pressable, { onPress }, children),
}));
jest.mock('@/components/ui/GradientGlassSurface', () => ({
  GradientGlassSurface: () => null,
}));
jest.mock('@/lib/utils', () => ({
  formatRelativeTime: () => '2m ago',
  safeHaptics: jest.fn(),
}));

import { TranscriptModal } from '../TranscriptModal';

describe('TranscriptModal', () => {
  it('shows Cleaned and Original tabs when originalText differs from cleaned text', () => {
    render(
      <TranscriptModal
        visible
        onClose={jest.fn()}
        transcript={{
          id: '1',
          text: 'Cleaned sentence.',
          originalText: 'um cleaned sentence',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        }}
      />,
    );

    expect(screen.getByText('Cleaned')).toBeTruthy();
    expect(screen.getByText('Original')).toBeTruthy();
    expect(screen.getByText('Cleaned sentence.')).toBeTruthy();

    fireEvent.press(screen.getByText('Original'));
    expect(screen.getByText('um cleaned sentence')).toBeTruthy();
  });

  it('hides Cleaned and Original tabs when originalText matches text or is absent', () => {
    const { rerender } = render(
      <TranscriptModal
        visible
        onClose={jest.fn()}
        transcript={{
          id: '2',
          text: 'Unchanged dictation.',
          originalText: 'Unchanged dictation.',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        }}
      />,
    );

    expect(screen.queryByText('Cleaned')).toBeNull();
    expect(screen.queryByText('Original')).toBeNull();

    rerender(
      <TranscriptModal
        visible
        onClose={jest.fn()}
        transcript={{
          id: '3',
          text: 'Only final text.',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        }}
      />,
    );

    expect(screen.queryByText('Cleaned')).toBeNull();
    expect(screen.queryByText('Original')).toBeNull();
  });

  it('calls onSaveAsNote with the currently displayed tab text when provided', () => {
    const onSaveAsNote = jest.fn();
    render(
      <TranscriptModal
        visible
        onClose={jest.fn()}
        onSaveAsNote={onSaveAsNote}
        transcript={{
          id: '4',
          text: 'Cleaned reminder.',
          originalText: 'raw reminder',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        }}
      />,
    );

    fireEvent.press(screen.getByTestId('transcript-save-as-note-button'));
    expect(onSaveAsNote).toHaveBeenCalledWith('Cleaned reminder.');

    fireEvent.press(screen.getByText('Original'));
    fireEvent.press(screen.getByTestId('transcript-save-as-note-button'));
    expect(onSaveAsNote).toHaveBeenLastCalledWith('raw reminder');
  });

  it('omits Save Note button when onSaveAsNote is not provided', () => {
    render(
      <TranscriptModal
        visible
        onClose={jest.fn()}
        transcript={{
          id: '5',
          text: 'Some text',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        }}
      />,
    );

    expect(screen.queryByTestId('transcript-save-as-note-button')).toBeNull();
  });
});
