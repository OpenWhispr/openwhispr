import React from 'react';
import { Platform } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockPush = jest.fn();
const mockLoadDictionary = jest.fn();
const mockLoadSnippets = jest.fn();
let mockDictionary = { entries: [] as unknown[], isLoaded: false, load: mockLoadDictionary };
let mockSnippets = { entries: [] as unknown[], isLoaded: false, load: mockLoadSnippets };
let mockConfig: Record<string, unknown> | null = null;
let mockSharedWordsLower = new Set<string>();

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/AccountAvatarButton', () => ({ AccountAvatarButton: () => null }));
jest.mock('@/components/features/myStyle/MyStyleArt', () => ({
  DictionaryArt: () => null,
  SnippetsArt: () => null,
  StyleArt: () => null,
}));
const mockReconcileKeyboardToneFromAppGroup = jest.fn(async () => undefined);
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
  useFocusEffect: (cb: () => void) => {
    const ReactModule = require('react');
    ReactModule.useEffect(() => cb(), [cb]);
  },
}));
jest.mock('@/lib/keyboardToneSync', () => ({
  reconcileKeyboardToneFromAppGroup: () => mockReconcileKeyboardToneFromAppGroup(),
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/store/useDictionaryStore', () => ({
  useDictionaryStore: (selector: (state: unknown) => unknown) => selector(mockDictionary),
}));
jest.mock('@/store/useSnippetsStore', () => ({
  useSnippetsStore: (selector: (state: unknown) => unknown) => selector(mockSnippets),
}));
jest.mock('@/store/useSharedDictionaryStore', () => ({
  useSharedDictionaryStore: (selector: (state: unknown) => unknown) =>
    selector({ sharedWordsLower: mockSharedWordsLower }),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector({ config: mockConfig }),
}));

import MyStyleScreen from '../MyStyleScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockDictionary = { entries: [], isLoaded: false, load: mockLoadDictionary };
  mockSnippets = { entries: [], isLoaded: false, load: mockLoadSnippets };
  mockConfig = null;
  mockSharedWordsLower = new Set();
});

it('loads both lists and hides their counts until they are read', () => {
  render(<MyStyleScreen />);
  expect(mockLoadDictionary).toHaveBeenCalledTimes(1);
  expect(mockLoadSnippets).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/words?$/)).toBeNull();
  expect(screen.getByText('Balanced')).toBeTruthy();
});

it('shows each count and the chosen tone', () => {
  mockDictionary = {
    entries: [
      { word: 'a', sharedAt: null },
      { word: 'b', sharedAt: null },
      { word: 'c', sharedAt: null },
    ],
    isLoaded: true,
    load: mockLoadDictionary,
  };
  mockSnippets = { entries: [{}], isLoaded: true, load: mockLoadSnippets };
  mockConfig = { keyboardTone: 'casual' };
  render(<MyStyleScreen />);
  expect(mockLoadDictionary).not.toHaveBeenCalled();
  expect(screen.getByText('3 words')).toBeTruthy();
  expect(screen.getByText('1 snippet')).toBeTruthy();
  expect(screen.getByText('Casual')).toBeTruthy();
});

it('counts words as the Dictionary lists them, leaving out ones moved to a shared list', () => {
  mockDictionary = {
    entries: [
      { word: 'Kubernetes', sharedAt: null },
      { word: 'OpenWhispr', sharedAt: 1700000000000 },
      // Shared, but its shared copy no longer applies, so it's personal again.
      { word: 'Figma', sharedAt: 1700000000000 },
    ],
    isLoaded: true,
    load: mockLoadDictionary,
  };
  mockSharedWordsLower = new Set(['openwhispr']);
  render(<MyStyleScreen />);
  expect(screen.getByText('2 words')).toBeTruthy();
});

it.each([
  ['my-style-dictionary', '/(tabs)/(dictionary)/dictionary'],
  ['my-style-snippets', '/(tabs)/(dictionary)/snippets'],
  ['my-style-style', '/(tabs)/(dictionary)/style'],
])('%s opens its screen', (testID, route) => {
  render(<MyStyleScreen />);
  fireEvent.press(screen.getByTestId(testID));
  expect(mockPush).toHaveBeenCalledWith(route);
});

it('skips keyboard-only options on Android', () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  try {
    render(<MyStyleScreen />);
    expect(screen.getByTestId('my-style-dictionary')).toBeTruthy();
    expect(screen.getByTestId('my-style-snippets')).toBeTruthy();
    expect(screen.queryByTestId('my-style-style')).toBeNull();
    expect(mockReconcileKeyboardToneFromAppGroup).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
  }
});

it('shows the active custom style rule name and reconciles keyboard state on focus', () => {
  mockConfig = {
    keyboardTone: 'formal',
    keyboardStyleRules: [
      {
        id: 'rule-slack',
        name: 'Slack Concise',
        enabled: true,
        style: { mode: 'custom', instruction: 'Be brief' },
      },
    ],
    activeKeyboardStyleRuleId: 'rule-slack',
  };
  render(<MyStyleScreen />);
  expect(screen.getByText('Slack Concise')).toBeTruthy();
  expect(mockReconcileKeyboardToneFromAppGroup).toHaveBeenCalledTimes(1);
});
