import React from 'react';
import { ActivityIndicator, Modal, View } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import { FormSheet } from '@/components/ui/FormSheet';

const mockUseSheetDragToDismiss = jest.fn(
  (_visible: boolean, _onClose: () => void, _enabled?: boolean) => ({
    dragGesture: {},
    sheetStyle: {},
  }),
);

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 20, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('react-native-reanimated', () => {
  const { View: RNView } = require('react-native');
  return {
    __esModule: true,
    default: { View: RNView },
  };
});
jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/Glass', () => {
  const Glass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  Glass.Interactive = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return { Glass };
});
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));
jest.mock('@/hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => 0 }));
jest.mock('@/hooks/useSheetDragToDismiss', () => ({
  useSheetDragToDismiss: (visible: boolean, onClose: () => void, enabled?: boolean) =>
    mockUseSheetDragToDismiss(visible, onClose, enabled),
}));

describe('FormSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows backdrop, close button, and modal requestClose dismissal by default', () => {
    const onClose = jest.fn();
    const { getByLabelText, UNSAFE_getByType } = render(
      <FormSheet
        visible
        onClose={onClose}
        title="Sheet Title"
        submitLabel="Save"
        canSubmit
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    expect(mockUseSheetDragToDismiss).toHaveBeenCalledWith(true, expect.any(Function), true);
    const dragOnClose = mockUseSheetDragToDismiss.mock.calls[0][1];
    dragOnClose();

    fireEvent.press(getByLabelText('Dismiss'));
    fireEvent.press(getByLabelText('Close'));
    UNSAFE_getByType(Modal).props.onRequestClose();

    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('blocks backdrop, close button, drag, and requestClose when dismissible is false', () => {
    const onClose = jest.fn();
    const { getByLabelText, queryByLabelText, UNSAFE_getByType } = render(
      <FormSheet
        visible
        onClose={onClose}
        dismissible={false}
        title="Importing"
        submitLabel="Importing…"
        canSubmit={false}
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    expect(mockUseSheetDragToDismiss).toHaveBeenCalledWith(true, expect.any(Function), false);
    const dragOnClose = mockUseSheetDragToDismiss.mock.calls[0][1];
    dragOnClose();

    expect(queryByLabelText('Dismiss')).toBeNull();
    fireEvent.press(getByLabelText('Dismiss', { includeHiddenElements: true }));
    fireEvent.press(getByLabelText('Close'));
    UNSAFE_getByType(Modal).props.onRequestClose();

    expect(onClose).not.toHaveBeenCalled();
  });

  it('renders an ActivityIndicator with contrasting color when isSubmitting is true', () => {
    const { UNSAFE_getByType, rerender } = render(
      <FormSheet
        visible
        onClose={jest.fn()}
        title="Sheet Title"
        submitLabel="Submitting…"
        canSubmit
        isSubmitting
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    expect(UNSAFE_getByType(ActivityIndicator).props.color).toBe('#FFFFFF');

    rerender(
      <FormSheet
        visible
        onClose={jest.fn()}
        title="Sheet Title"
        submitLabel="Submitting…"
        canSubmit={false}
        isSubmitting
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    expect(UNSAFE_getByType(ActivityIndicator).props.color).toBeUndefined();
  });

  it('forwards onDismiss to Modal', () => {
    const onDismiss = jest.fn();
    const { UNSAFE_getByType } = render(
      <FormSheet
        visible
        onClose={jest.fn()}
        onDismiss={onDismiss}
        title="Sheet Title"
        submitLabel="Save"
        canSubmit
        onSubmit={jest.fn()}
      >
        <View />
      </FormSheet>,
    );

    UNSAFE_getByType(Modal).props.onDismiss();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('disables destructiveAction while isSubmitting is true', () => {
    const onDelete = jest.fn();
    const { getByRole, rerender } = render(
      <FormSheet
        visible
        onClose={jest.fn()}
        title="Sheet Title"
        submitLabel="Saving…"
        canSubmit={false}
        isSubmitting
        onSubmit={jest.fn()}
        destructiveAction={{ label: 'Delete', onPress: onDelete }}
      >
        <View />
      </FormSheet>,
    );

    const deleteButton = getByRole('button', { name: 'Delete' });
    fireEvent.press(deleteButton);
    expect(onDelete).not.toHaveBeenCalled();

    rerender(
      <FormSheet
        visible
        onClose={jest.fn()}
        title="Sheet Title"
        submitLabel="Save"
        canSubmit
        isSubmitting={false}
        onSubmit={jest.fn()}
        destructiveAction={{ label: 'Delete', onPress: onDelete }}
      >
        <View />
      </FormSheet>,
    );

    fireEvent.press(getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
