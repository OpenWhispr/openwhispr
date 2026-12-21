import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { KeyboardStyleRule } from '@/types';

const mockSetKeyboardTone = jest.fn();
const mockSetActiveKeyboardStyleRule = jest.fn();
const mockSaveKeyboardStyleRules = jest.fn();
const mockReconcile = jest.fn(async () => {});

let mockConfig: Record<string, unknown> | null = null;
let mockActiveMode = 'cloud';

jest.mock('expo-router', () => ({
  useFocusEffect: (cb: () => void) => {
    const ReactModule = require('react');
    ReactModule.useEffect(() => cb(), [cb]);
  },
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/SettingsScreen', () => ({
  SettingsScreen: ({ children }: { children: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View>{children}</View>;
  },
}));
jest.mock('@/components/ui/SettingsSection', () => ({
  SettingsSection: ({ title, children }: { title?: string; children: React.ReactNode }) => {
    const { Text, View } = require('react-native');
    return (
      <View>
        {title ? <Text>{title}</Text> : null}
        {children}
      </View>
    );
  },
  SettingsRow: ({
    title,
    description,
    onPress,
    rightElement,
    testID,
  }: {
    title: string;
    description?: string;
    onPress?: () => void;
    rightElement?: React.ReactNode;
    testID?: string;
  }) => {
    const { Pressable, Text, View } = require('react-native');
    return (
      <View>
        <Pressable testID={testID} onPress={onPress}>
          <Text>{title}</Text>
          {description ? <Text>{description}</Text> : null}
        </Pressable>
        {rightElement}
      </View>
    );
  },
}));
jest.mock('@/components/features/StyleRuleSheet', () => ({
  StyleRuleSheet: ({
    visible,
    initial,
    onSubmit,
    onDelete,
  }: {
    visible: boolean;
    initial?: KeyboardStyleRule | null;
    onSubmit: (rule: KeyboardStyleRule) => void;
    onDelete?: (id: string) => void;
  }) => {
    if (!visible) return null;
    const { Pressable, Text, View } = require('react-native');
    return (
      <View testID="mock-style-rule-sheet">
        <Text>{initial ? `Editing ${initial.name}` : 'Creating rule'}</Text>
        <Pressable
          testID="mock-submit-rule"
          onPress={() =>
            onSubmit({
              id: initial?.id ?? 'rule-new',
              name: initial?.name ?? 'Bullet Notes',
              enabled: true,
              style: { mode: 'custom', instruction: 'Use bullets' },
            })
          }
        >
          <Text>Save mock</Text>
        </Pressable>
        {initial && onDelete ? (
          <Pressable testID="mock-delete-rule" onPress={() => onDelete(initial.id)}>
            <Text>Delete mock</Text>
          </Pressable>
        ) : null}
      </View>
    );
  },
}));
jest.mock('@/lib/keyboardToneSync', () => ({
  setKeyboardTone: (...args: unknown[]) => mockSetKeyboardTone(...args),
  setActiveKeyboardStyleRule: (...args: unknown[]) => mockSetActiveKeyboardStyleRule(...args),
  saveKeyboardStyleRules: (...args: unknown[]) => mockSaveKeyboardStyleRules(...args),
  reconcileKeyboardToneFromAppGroup: () => mockReconcile(),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector({ config: mockConfig }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: unknown) => unknown) =>
    selector({ activeMode: mockActiveMode }),
}));
jest.mock('@/store/useCustomPromptsStore', () => ({
  useCustomPromptsStore: (selector: (state: unknown) => unknown) =>
    selector({ customPrompts: { cleanup: '' } }),
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));

import { KeyboardToneSettings } from '../KeyboardToneScreen';

const slackRule: KeyboardStyleRule = {
  id: 'rule-slack',
  name: 'Slack Concise',
  enabled: true,
  style: { mode: 'custom', instruction: 'Be brief and punchy' },
  overrides: { translationTarget: 'es' },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveMode = 'cloud';
  mockConfig = {
    defaultMode: 'cloud',
    cleanupEnabled: true,
    keyboardTone: 'default',
    keyboardStyleRules: [slackRule],
    activeKeyboardStyleRuleId: 'rule-slack',
  };
});

describe('KeyboardToneSettings with custom rules', () => {
  it('renders custom rules, shows custom rule preview, and allows activating a built-in tone', () => {
    render(<KeyboardToneSettings showPreview />);

    expect(screen.getByText('Custom Rules')).toBeTruthy();
    expect(screen.getAllByText('Slack Concise').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('tone-preview-written').props.children).toContain(
      'Be brief and punchy',
    );

    fireEvent.press(screen.getByText('Casual'));
    expect(mockSetKeyboardTone).toHaveBeenCalledWith('casual');
  });

  it('activates a saved rule when pressed and opens the sheet to create, edit, and delete rules', () => {
    mockConfig = {
      defaultMode: 'cloud',
      cleanupEnabled: true,
      keyboardTone: 'formal',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: null,
    };
    render(<KeyboardToneSettings showPreview />);

    fireEvent.press(screen.getByText('Slack Concise'));
    expect(mockSetActiveKeyboardStyleRule).toHaveBeenCalledWith('rule-slack');

    fireEvent.press(screen.getByText('Add Custom Rule'));
    expect(screen.getByText('Creating rule')).toBeTruthy();
    fireEvent.press(screen.getByTestId('mock-submit-rule'));
    expect(mockSaveKeyboardStyleRules).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'rule-new', name: 'Bullet Notes' }), slackRule],
      'rule-new',
    );

    fireEvent.press(screen.getByTestId('edit-style-rule-rule-slack'));
    expect(screen.getByText('Editing Slack Concise')).toBeTruthy();
    fireEvent.press(screen.getByTestId('mock-delete-rule'));
    expect(mockSaveKeyboardStyleRules).toHaveBeenCalledWith([], undefined);
  });

  it('tapping the edit button does not activate an inactive custom rule', () => {
    mockConfig = {
      defaultMode: 'cloud',
      cleanupEnabled: true,
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: null,
    };
    render(<KeyboardToneSettings showPreview />);

    fireEvent.press(screen.getByTestId('edit-style-rule-rule-slack'));
    expect(screen.getByText('Editing Slack Concise')).toBeTruthy();
    expect(mockSetActiveKeyboardStyleRule).not.toHaveBeenCalled();
  });

  it('shows the on-device cleanup notice when cleanup is set to local in cloud mode', () => {
    mockConfig = {
      defaultMode: 'cloud',
      cleanupEnabled: true,
      inference: { cleanup: { mode: 'local' } },
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    render(<KeyboardToneSettings showPreview />);

    expect(
      screen.getByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeTruthy();
  });
});
