import React from 'react';
import { StyleSheet, View } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import { Fab } from '@/components/ui/Fab';
import { FormSheet } from '@/components/ui/FormSheet';
import { NotesTopBar } from '@/components/notes/NotesTopBar';
import { NoteChatSheet } from '@/components/notes/NoteChatSheet';
import { KeyboardDetectedToast } from '@/components/onboarding/KeyboardDetectedToast';
import { READABLE_CONTENT_MAX_WIDTH } from '@/components/ui/readableColumn';

let mockInsets = { top: 20, right: 0, bottom: 0, left: 0 };

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => mockInsets,
}));
jest.mock('expo-router/react-navigation', () => ({
  useIsFocused: () => true,
}));
jest.mock('react-native-reanimated', () => {
  const { View: RNView } = require('react-native');
  return {
    __esModule: true,
    default: { View: RNView },
    FadeInDown: { duration: () => undefined },
    FadeOutDown: { duration: () => undefined },
    Easing: { cubic: 'cubic', out: () => 'out', in: () => 'in' },
    useSharedValue: (initial: number) => ({ value: initial }),
    useAnimatedStyle: () => ({}),
    withTiming: (target: number) => target,
  };
});
jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-glass-effect', () => ({
  GlassContainer: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/Glass', () => {
  const Glass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  Glass.Interactive = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return { Glass };
});
jest.mock('@/components/ui/GlassIconButton', () => ({
  GlassIconButton: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/GlassBackButton', () => ({ GlassBackButton: () => null }));
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));
jest.mock('@/components/ui/SearchField', () => ({ SearchField: () => null }));
jest.mock('@/components/chat/ChatAssistantMessage', () => ({ ChatAssistantMessage: () => null }));
jest.mock('@/components/chat/ChatUserBubble', () => ({ ChatUserBubble: () => null }));
jest.mock('@/hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => 0 }));
jest.mock('@/hooks/useSheetDragToDismiss', () => ({
  useSheetDragToDismiss: () => ({ dragGesture: {}, sheetStyle: {} }),
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/lib/fonts', () => ({ AppFont: { regular: 'System' } }));
jest.mock('@/config/colors', () => ({
  APP_BACKGROUND: '#F8F6F5',
  iosColor: () => '#000000',
}));

type JsonNode = {
  type?: string;
  props?: Record<string, unknown>;
  children?: (JsonNode | string)[];
};

function findNodes(
  node: JsonNode | JsonNode[] | null,
  predicate: (candidate: JsonNode) => boolean,
): JsonNode[] {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap((item) => findNodes(item, predicate));
  const matches = predicate(node) ? [node] : [];
  const children = node.children ?? [];
  for (const child of children) {
    if (typeof child === 'object' && child !== null) {
      matches.push(...findNodes(child, predicate));
    }
  }
  return matches;
}

describe('iPhone Duo wide-window and outer-display controls', () => {
  const ReactNative = require('react-native');
  let dimensionsSpy: jest.SpyInstance;

  beforeEach(() => {
    mockInsets = { top: 20, right: 0, bottom: 0, left: 0 };
    dimensionsSpy = jest.spyOn(ReactNative, 'useWindowDimensions');
  });

  afterEach(() => {
    dimensionsSpy.mockRestore();
  });

  it('positions Fab and its MiniAction along the readable column edge on wide windows', () => {
    // Duo inner sideways: 951pt wide with 70pt right column -> columnInset = (881 - 672) / 2 = 104.5.
    mockInsets = { top: 20, right: 70, bottom: 0, left: 0 };
    dimensionsSpy.mockReturnValue({ width: 951, height: 669, scale: 3, fontScale: 1 });

    const { getByLabelText, toJSON } = render(
      <Fab
        icon="plus"
        mdIcon="Plus"
        accessibilityLabel="Create"
        actions={[{ id: 'note', label: 'New note', icon: 'doc', mdIcon: 'FileText' }]}
        onActionPress={jest.fn()}
      />,
    );

    fireEvent.press(getByLabelText('Create'));

    const positioned = findNodes(toJSON() as JsonNode, (node) => {
      const flat = StyleSheet.flatten(node.props?.style as never) as
        | Record<string, unknown>
        | undefined;
      return typeof flat?.right === 'number';
    }).map((node) => (StyleSheet.flatten(node.props?.style as never) as { right: number }).right);

    // Main FAB: 20 + 104.5 = 124.5; MiniAction: 124.5 + 6 = 130.5.
    expect(positioned).toContain(124.5);
    expect(positioned).toContain(130.5);
  });

  it('insets FormSheet by side safe areas plus readable column margin', () => {
    mockInsets = { top: 20, right: 70, bottom: 0, left: 0 };
    dimensionsSpy.mockReturnValue({ width: 951, height: 669, scale: 3, fontScale: 1 });

    const { toJSON } = render(
      <FormSheet
        visible
        onClose={jest.fn()}
        title="Add words"
        submitLabel="Save"
        canSubmit
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    const sheet = findNodes(toJSON() as JsonNode, (node) => {
      const flat = StyleSheet.flatten(node.props?.style as never) as
        | Record<string, unknown>
        | undefined;
      return flat?.left === 104.5 && flat?.right === 174.5;
    });
    expect(sheet.length).toBeGreaterThan(0);
  });

  it('pads NoteChatSheet container by horizontal safe-area insets on Duo outer display', () => {
    mockInsets = { top: 20, right: 76, bottom: 0, left: 0 };
    dimensionsSpy.mockReturnValue({ width: 466, height: 852, scale: 3, fontScale: 1 });

    const { toJSON } = render(
      <NoteChatSheet
        visible
        messages={[]}
        suggestions={[]}
        draft=""
        error={null}
        onDraftChange={jest.fn()}
        onSend={jest.fn()}
        onSuggestion={jest.fn()}
        onRetry={jest.fn()}
        onClear={jest.fn()}
        onClose={jest.fn()}
        isProcessing={false}
        canSend
      />,
    );

    const padded = findNodes(toJSON() as JsonNode, (node) => {
      const flat = StyleSheet.flatten(node.props?.style as never) as
        | Record<string, unknown>
        | undefined;
      return flat?.paddingLeft === 0 && flat?.paddingRight === 76;
    });
    expect(padded.length).toBeGreaterThan(0);
  });

  it('constrains NotesTopBar to the readable column on wide windows', () => {
    const { toJSON } = render(
      <NotesTopBar title="Folders" searchValue="" onSearchChange={jest.fn()} />,
    );
    const root = toJSON() as JsonNode;
    const flat = StyleSheet.flatten(root.props?.style as never) as Record<string, unknown>;
    expect(flat).toMatchObject({
      maxWidth: READABLE_CONTENT_MAX_WIDTH,
      alignSelf: 'center',
    });
  });

  it('anchors KeyboardDetectedToast in a SafeAreaView and readableColumn so fullscreen and pageSheet modals both fit', () => {
    const { toJSON } = render(<KeyboardDetectedToast message="Keyboard enabled" />);
    const root = toJSON() as JsonNode;
    expect(root.props?.edges).toEqual(['top', 'left', 'right']);
    expect(StyleSheet.flatten(root.props?.style as never)).toMatchObject({
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
    });

    const readable = findNodes(root, (node) => {
      const flat = StyleSheet.flatten(node.props?.style as never) as
        | Record<string, unknown>
        | undefined;
      return flat?.maxWidth === READABLE_CONTENT_MAX_WIDTH && flat?.alignSelf === 'center';
    });
    expect(readable.length).toBeGreaterThan(0);
  });
});
