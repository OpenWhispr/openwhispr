import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { KeyboardStyleRule } from '@/types';

const mockSetKeyboardTone = jest.fn();
const mockSetActiveKeyboardStyleRule = jest.fn();
const mockSaveKeyboardStyleRules = jest.fn();
const mockReconcile = jest.fn(async () => {});

let mockConfig: Record<string, unknown> | null = null;
let mockActiveMode = 'cloud';
let mockUser: { id: string; isAnonymous: boolean } | null = null;

type MockPanCallbacks = {
  onStart?: (event: { x: number }) => void;
  onUpdate?: (event: { x: number }) => void;
  onEnd?: (event: { x: number }, success: boolean) => void;
  onFinalize?: () => void;
};
let latestPanCallbacks: MockPanCallbacks = {};

jest.mock('react-native-gesture-handler', () => {
  const makePan = () => {
    const callbacks: MockPanCallbacks = {};
    latestPanCallbacks = callbacks;
    const gesture: Record<string, unknown> = {};
    for (const method of [
      'activeOffsetX',
      'failOffsetY',
      'shouldCancelWhenOutside',
      'maxDistance',
      'runOnJS',
    ]) {
      gesture[method] = () => gesture;
    }
    gesture.onStart = (fn: MockPanCallbacks['onStart']) => {
      callbacks.onStart = fn;
      return gesture;
    };
    gesture.onUpdate = (fn: MockPanCallbacks['onUpdate']) => {
      callbacks.onUpdate = fn;
      return gesture;
    };
    gesture.onEnd = (fn: MockPanCallbacks['onEnd']) => {
      callbacks.onEnd = fn;
      return gesture;
    };
    gesture.onFinalize = (fn: MockPanCallbacks['onFinalize']) => {
      callbacks.onFinalize = fn;
      return gesture;
    };
    return gesture;
  };
  const makeTap = () => {
    const gesture: Record<string, unknown> = {};
    for (const method of ['maxDistance', 'runOnJS', 'onEnd']) {
      gesture[method] = () => gesture;
    }
    return gesture;
  };
  return {
    Gesture: {
      Pan: makePan,
      Tap: makeTap,
      Race: () => makeTap(),
    },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});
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
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: mockUser }),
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
  mockUser = { id: 'user-1', isAnonymous: false };
  mockConfig = {
    defaultMode: 'cloud',
    cleanupEnabled: true,
    keyboardTone: 'default',
    keyboardStyleRules: [],
    activeKeyboardStyleRuleId: null,
  };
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

describe('KeyboardToneSettings tone slider', () => {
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

  it('reverts preview without committing when a slider pan gesture is cancelled', () => {
    const { getByTestId } = render(<KeyboardToneSettings showPreview />);
    const slider = getByTestId('tone-slider');
    // Trigger onLayout on the track container inside the slider so trackWidth > 0.
    const trackContainer = slider.children[0] as unknown as {
      props: { onLayout: (e: { nativeEvent: { layout: { width: number } } }) => void };
    };
    fireEvent(trackContainer as never, 'layout', { nativeEvent: { layout: { width: 200 } } });

    const { act } = require('@testing-library/react-native');
    act(() => {
      latestPanCallbacks.onStart?.({ x: 113 });
      latestPanCallbacks.onUpdate?.({ x: 213 }); // excited stop
    });
    expect(getByTestId('tone-preview-written').props.children).toContain('!');

    // Cancelled pan fires onEnd(..., false) followed by onFinalize().
    act(() => {
      latestPanCallbacks.onEnd?.({ x: 213 }, false);
      latestPanCallbacks.onFinalize?.();
    });

    expect(mockSetKeyboardTone).not.toHaveBeenCalled();
    expect(getByTestId('tone-preview-written').props.children).toBe(
      "Hey, can we move the design sync to Thursday? I'll send the agenda tonight.",
    );
  });
});

describe('KeyboardToneSettings with custom rules', () => {
  beforeEach(() => {
    mockConfig = {
      defaultMode: 'cloud',
      cleanupEnabled: true,
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
  });

  it('renders custom rules, shows custom rule preview, and allows activating a built-in tone via slider', () => {
    render(<KeyboardToneSettings showPreview />);

    expect(screen.getByText('Custom Rules')).toBeTruthy();
    expect(screen.getAllByText('Slack Concise').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('tone-preview-written').props.children).toContain(
      'Be brief and punchy',
    );
    expect(screen.getByText('Translate → Spanish')).toBeTruthy();

    fireEvent.press(screen.getByTestId('tone-stop-casual'));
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

  it('hides the cleanup notice in Local Mode when cleanup runs on Cloud or BYOK', () => {
    mockActiveMode = 'private';
    mockUser = { id: 'user-1', isAnonymous: false };
    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: true,
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    const { rerender } = render(<KeyboardToneSettings showPreview />);
    expect(
      screen.queryByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeNull();

    mockUser = null;
    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: true,
      inference: {
        cleanup: { mode: 'providers', providerId: 'openai', modelId: 'gpt-5-mini' },
      },
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    rerender(<KeyboardToneSettings showPreview />);
    expect(
      screen.queryByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeNull();
  });

  it('shows the cleanup notice in Local Mode when cleanup runs on-device or is turned off', () => {
    mockActiveMode = 'private';
    mockUser = null;
    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: true,
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    const { rerender } = render(<KeyboardToneSettings showPreview />);
    expect(
      screen.getByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeTruthy();

    mockUser = { id: 'user-1', isAnonymous: false };
    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: true,
      inference: { cleanup: { mode: 'local' } },
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    rerender(<KeyboardToneSettings showPreview />);
    expect(
      screen.getByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeTruthy();

    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: false,
      keyboardTone: 'default',
      keyboardStyleRules: [slackRule],
      activeKeyboardStyleRuleId: 'rule-slack',
    };
    rerender(<KeyboardToneSettings showPreview />);
    expect(
      screen.getByText(/Custom styles and tones require Cloud or Bring Your Own Key/),
    ).toBeTruthy();
  });
});
