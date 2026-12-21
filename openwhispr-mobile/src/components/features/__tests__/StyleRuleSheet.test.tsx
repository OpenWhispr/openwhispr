import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { KeyboardStyleRule } from '@/types';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/SettingsSwitch', () => ({
  SettingsSwitch: () => null,
}));
jest.mock('@/components/ui/FormSheet', () => ({
  FormSheet: ({
    visible,
    title,
    children,
  }: {
    visible: boolean;
    title: string;
    children: React.ReactNode;
  }) => {
    if (!visible) return null;
    const { Text, View } = require('react-native');
    return (
      <View>
        <Text>{title}</Text>
        {children}
      </View>
    );
  },
}));
jest.mock('@react-native-menu/menu', () => ({
  MenuView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));

import { StyleRuleSheet } from '../StyleRuleSheet';

beforeEach(() => {
  jest.clearAllMocks();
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

describe('StyleRuleSheet collapsible overrides', () => {
  it('keeps language and translation overrides collapsed by default for a new rule and expands on tap', () => {
    render(<StyleRuleSheet visible onClose={jest.fn()} existingNames={[]} onSubmit={jest.fn()} />);

    expect(screen.getByText('Language & translation')).toBeTruthy();
    expect(screen.getByText('Optional')).toBeTruthy();
    expect(screen.queryByText('Dictation language')).toBeNull();
    expect(screen.queryByText('Translate to')).toBeNull();

    fireEvent.press(screen.getByTestId('style-rule-overrides-toggle'));

    expect(screen.getByText('Dictation language')).toBeTruthy();
    expect(screen.getByText('Translate to')).toBeTruthy();
  });

  it('auto-expands overrides when switching to Default mode', () => {
    render(<StyleRuleSheet visible onClose={jest.fn()} existingNames={[]} onSubmit={jest.fn()} />);

    expect(screen.queryByText('Dictation language')).toBeNull();

    fireEvent.press(screen.getByTestId('style-mode-default'));

    expect(screen.getByText('Dictation language')).toBeTruthy();
    expect(screen.getByText('Translate to')).toBeTruthy();
  });

  it('auto-expands overrides and displays active summary when editing a rule with overrides', () => {
    const initialRule: KeyboardStyleRule = {
      id: 'rule-es',
      name: 'Client ES',
      enabled: true,
      style: { mode: 'custom', instruction: 'Warm and concise' },
      overrides: { language: 'es', translationTarget: 'en-US' },
    };

    render(
      <StyleRuleSheet
        visible
        onClose={jest.fn()}
        initial={initialRule}
        existingNames={[]}
        onSubmit={jest.fn()}
      />,
    );

    expect(screen.getByText('Dictation language')).toBeTruthy();
    expect(screen.getByText('Translate to')).toBeTruthy();
    expect(screen.getByText('Spanish · → English (US)')).toBeTruthy();
  });
});
