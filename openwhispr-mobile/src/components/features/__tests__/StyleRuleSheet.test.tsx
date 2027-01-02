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
    submitLabel,
    canSubmit,
    onSubmit,
    children,
  }: {
    visible: boolean;
    title: string;
    submitLabel: string;
    canSubmit: boolean;
    onSubmit: () => void;
    children: React.ReactNode;
  }) => {
    if (!visible) return null;
    const { Pressable, Text, View } = require('react-native');
    return (
      <View>
        <Text>{title}</Text>
        {children}
        <Pressable
          testID="form-sheet-submit"
          disabled={!canSubmit}
          accessibilityState={{ disabled: !canSubmit }}
          onPress={onSubmit}
        >
          <Text>{submitLabel}</Text>
        </Pressable>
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

  it('shows inline duplicate-name alert, disables submit, and saves valid rules with quick starters', () => {
    const onSubmit = jest.fn();
    const onClose = jest.fn();
    render(
      <StyleRuleSheet
        visible
        onClose={onClose}
        existingNames={['slack concise']}
        onSubmit={onSubmit}
      />,
    );

    const nameInput = screen.getByLabelText('Rule name');
    fireEvent.changeText(nameInput, 'Slack Concise');
    expect(screen.getByText('A style rule with that name already exists.')).toBeTruthy();
    expect(screen.getByTestId('form-sheet-submit').props.accessibilityState.disabled).toBe(true);

    fireEvent.changeText(nameInput, 'Quick Notes');
    expect(screen.queryByText('A style rule with that name already exists.')).toBeNull();
    fireEvent.press(screen.getByText('Bullet points'));
    expect(screen.getByTestId('form-sheet-submit').props.accessibilityState.disabled).toBe(false);

    fireEvent.press(screen.getByTestId('form-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Quick Notes',
        enabled: true,
        style: expect.objectContaining({ mode: 'custom' }),
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('StyleRuleSheet custom style length', () => {
  const submitDisabled = () =>
    screen.getByTestId('form-sheet-submit').props.accessibilityState.disabled;

  it('keeps an over-long paste whole and blocks Save until it fits', () => {
    const onSubmit = jest.fn();
    render(<StyleRuleSheet visible onClose={jest.fn()} existingNames={[]} onSubmit={onSubmit} />);
    fireEvent.changeText(screen.getByLabelText('Rule name'), 'Long');
    const field = () => screen.getByLabelText('Custom style instructions');

    // The native input does the cutting, so check the prop that asks for it.
    expect(field().props.maxLength).toBeUndefined();
    fireEvent.changeText(field(), 'a'.repeat(620));
    expect(field().props.value).toHaveLength(620);
    expect(screen.getByText('620/500').props.className).toContain('text-red-text');
    expect(screen.getByText('Shorten the instructions to 500 characters to save.')).toBeTruthy();
    expect(submitDisabled()).toBe(true);

    fireEvent.changeText(field(), `${'a'.repeat(500)}\n`);
    expect(screen.getByText('500/500').props.className).not.toContain('text-red-text');
    expect(submitDisabled()).toBe(false);
    fireEvent.press(screen.getByTestId('form-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ style: { mode: 'custom', instruction: 'a'.repeat(500) } }),
    );
  });

  it('lets another style be saved while the custom draft is too long', () => {
    render(<StyleRuleSheet visible onClose={jest.fn()} existingNames={[]} onSubmit={jest.fn()} />);
    fireEvent.changeText(screen.getByLabelText('Rule name'), 'Long');
    fireEvent.changeText(screen.getByLabelText('Custom style instructions'), 'a'.repeat(501));
    expect(submitDisabled()).toBe(true);
    fireEvent.press(screen.getByTestId('style-mode-raw'));
    expect(submitDisabled()).toBe(false);
  });
});
