import React from 'react';
import { act, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, StyleSheet, useColorScheme } from 'react-native';

const mockPrepare = jest.fn(async () => true);
jest.mock('../../../../modules/android-dictation/src/themeFade', () => ({
  prepareThemeFade: () => mockPrepare(),
  fadeTheme: jest.fn(),
}));
jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({
  __esModule: true,
  default: jest.fn(() => 'light'),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-router', () => ({ router: { push: jest.fn(), back: jest.fn() } }));
jest.mock('@react-navigation/native', () => ({ useScrollToTop: jest.fn() }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return {
    SafeAreaView: (props: object) => require('react').createElement(View, props),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});
jest.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: jest.fn() },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', dir: () => 'ltr' } }),
}));
jest.mock('@/android/strings', () => ({
  __esModule: true,
  default: { addResourceBundle: jest.fn(), t: (key: string) => key, language: 'en' },
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('react-native-svg', () => ({ SvgXml: () => null }));
jest.mock('@/android/navigationBar', () => ({
  useNavigationBar: () => ({ buttons: true, inset: 0 }),
  useNavigationBarCanvas: jest.fn(),
}));
jest.mock('@/android/shared/hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => 0 }));
jest.mock('@/android/shared/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/android/notes/pendingDeletes', () => ({ consumeRestored: () => false }));
jest.mock('@/lib/snippetClose', () => ({
  createSnippetCloseHandler: ({ onClose }: { onClose: () => void }) => onClose,
}));
jest.mock('@/hooks/useAndroidCopy', () => ({ useAndroidCopy: () => ({ copy: {} }) }));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign(
    (pick: (s: object) => unknown) => pick({ user: { id: 'test-user' }, isGuest: false }),
    { getState: () => ({ user: { id: 'test-user' }, isGuest: false }) },
  ),
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('react-native-gesture-handler', () => {
  const chain: Record<string, unknown> = {};
  for (const name of ['enabled', 'activeOffsetX', 'failOffsetY', 'onStart', 'onUpdate', 'onEnd'])
    chain[name] = () => chain;
  return {
    Gesture: { Pan: () => chain },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    Easing: { out: () => undefined, inOut: () => undefined, cubic: undefined, quad: undefined },
    interpolate: () => 0,
    runOnJS: (fn: unknown) => fn,
    useSharedValue: (value: unknown) => ({ value }),
    useAnimatedStyle: () => ({}),
    withDelay: (_: number, value: unknown) => value,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
    withRepeat: (value: unknown) => value,
    cancelAnimation: () => undefined,
  };
});

jest.mock('@/android/store/useDictionaryStore', () => {
  const { create } = require('zustand') as typeof import('zustand');
  return {
    useDictionaryStore: create<{
      entries: import('@/android/store/createDictionaryStore').DictionaryEntry[];
      isLoaded: boolean;
      load: () => Promise<void>;
      reset: () => void;
      addWords: (input: string) => void;
      addLearnedWords: (words: string[]) => void;
      removeWord: (word: string) => void;
      renameWord: (from: string, to: string, source: 'manual' | 'learned') => void;
      clearAll: () => void;
    }>(() => ({
      entries: [],
      isLoaded: true,
      load: jest.fn(async () => undefined),
      reset: jest.fn(),
      addWords: jest.fn(),
      addLearnedWords: jest.fn(),
      removeWord: jest.fn(),
      renameWord: jest.fn(),
      clearAll: jest.fn(),
    })),
  };
});

jest.mock('@/android/store/useSnippetsStore', () => {
  const { create } = require('zustand') as typeof import('zustand');
  return {
    useSnippetsStore: create(() => ({
      entries: [
        { trigger: 'addr', replacement: '123 Main St' },
        { trigger: 'sig', replacement: 'Best regards' },
      ],
      isLoaded: true,
      load: jest.fn(async () => undefined),
      addSnippet: jest.fn(),
      updateSnippet: jest.fn(),
      removeSnippet: jest.fn(),
    })),
  };
});

jest.mock('@/android/shared/store/useSharedDictionaryStore', () => {
  const { create } = require('zustand') as typeof import('zustand');
  return {
    useSharedDictionaryStore: create(() => ({
      sharedWordsLower: new Set<string>(),
      hiddenOnlyKeys: new Set<string>(),
      summary: null,
    })),
  };
});

import { ThemeProvider } from '../../ThemeProvider';
import { darkTheme, lightTheme } from '../../theme';
import { useDictionaryStore, type DictionaryEntry } from '@/android/store/useDictionaryStore';
import { showToast } from '../../settings/kit';
import DictionaryRoot from '../DictionaryRoot';
import { useLearnedWords } from '../learned';
import { renameWord } from '../sheets';
import { dictionaryT } from '../strings';
import { shortDate } from '../time';

const mockScheme = useColorScheme as jest.MockedFunction<typeof useColorScheme>;
const flat = (style: unknown) => StyleSheet.flatten(style as never) as Record<string, unknown>;

function buildThousandWords(): DictionaryEntry[] {
  const base = Date.parse('2026-12-15T10:00:00.000Z');
  return Array.from({ length: 1000 }, (_, i) => ({
    word: i === 0 ? 'شوف، يب، ساوي' : `DictWord_${String(i).padStart(4, '0')}`,
    source: i % 10 === 0 ? ('learned' as const) : ('manual' as const),
    addedAt: base - i * 1000,
    sharedAt: null,
  }));
}

describe('DictionaryRoot virtualization at 1,000 words', () => {
  beforeEach(() => {
    mockScheme.mockReturnValue('light');
    useLearnedWords.setState({ saved: {}, loaded: true });
    useDictionaryStore.setState({ entries: buildThousandWords(), isLoaded: true });
  });

  it('mounts only a small virtualized window instead of all 1,000 word rows and shares reduce-motion queries', async () => {
    const isReduceSpy = jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockResolvedValue(false);

    render(
      <ThemeProvider>
        <DictionaryRoot />
      </ThemeProvider>,
    );
    await act(async () => {});

    // First word (Arabic phrase) is rendered, while the 999th off-screen word is NOT mounted.
    expect(screen.getByText('شوف، يب، ساوي')).toBeTruthy();
    expect(screen.queryByText('DictWord_0999')).toBeNull();
    // SegmentedControl + shared useReduceMotion = at most 2 queries instead of 1,001.
    expect(isReduceSpy.mock.calls.length).toBeLessThanOrEqual(2);
    isReduceSpy.mockRestore();
  });

  it('keeps mounted rows in place across light/dark switch, toast notifications, and inserting a new top word', async () => {
    const base = Date.parse('2026-12-15T10:00:00.000Z');
    useDictionaryStore.setState({
      entries: [
        { word: 'Alpha', source: 'manual', addedAt: base, sharedAt: null },
        { word: 'Beta', source: 'manual', addedAt: base - 1000, sharedAt: null },
      ],
      isLoaded: true,
    });

    const view = render(
      <ThemeProvider>
        <DictionaryRoot />
      </ThemeProvider>,
    );

    const alphaNode = screen.getByText('Alpha');
    expect(flat(alphaNode.props.style).color).toBe(lightTheme.ink);

    // Inserting a newer word at index 0 demotes Alpha from first=true to first=false without remounting it.
    act(() => {
      useDictionaryStore.setState({
        entries: [
          { word: 'Newest', source: 'manual', addedAt: base + 1000, sharedAt: null },
          // Fresh object reference mimicking readAllActiveEntries()
          { word: 'Alpha', source: 'manual', addedAt: base, sharedAt: null },
          { word: 'Beta', source: 'manual', addedAt: base - 1000, sharedAt: null },
        ],
      });
    });
    expect(screen.getByText('Alpha')).toBe(alphaNode);

    // Firing a toast hides the floating button without unmounting or disturbing rows.
    act(() => {
      showToast('Added 1 word');
    });
    expect(screen.getByText('Alpha')).toBe(alphaNode);

    // Live theme switch repaints ink in place without remounting.
    mockScheme.mockReturnValue('dark');
    await act(async () => {
      view.rerender(
        <ThemeProvider>
          <DictionaryRoot />
        </ThemeProvider>,
      );
    });
    expect(screen.getByText('Alpha')).toBe(alphaNode);
    expect(flat(screen.getByText('Alpha').props.style).color).toBe(darkTheme.ink);
  });

  it('uses single-pass store.renameWord when editing a word', () => {
    const renameSpy = jest.fn();
    const removeSpy = jest.fn();
    useDictionaryStore.setState({
      entries: [{ word: 'Synty', source: 'manual', addedAt: 1000, sharedAt: null }],
      renameWord: renameSpy,
      removeWord: removeSpy,
    });

    const err = renameWord(
      { word: 'Synty', source: 'manual', addedAt: 1000, sharedAt: null },
      'Synthesia',
      dictionaryT,
    );
    expect(err).toBeNull();
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(renameSpy).toHaveBeenCalledWith('Synty', 'Synthesia', 'manual');
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('guards out-of-range timestamps and invalid locale tags in shortDate', () => {
    expect(shortDate(Number.NaN, 'en')).toBe('');
    expect(shortDate(1e20, 'en')).toBe('');
    expect(() => shortDate(1700000000000, 'en_US')).not.toThrow();
    expect(shortDate(1700000000000, 'en_US').length).toBeGreaterThan(0);
  });
});
