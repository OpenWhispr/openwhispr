import React from 'react';
import { Alert } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

let mockActiveMode = 'private';
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/store/useAuthStore', () => ({ useAuthStore: () => null }));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('@/android/strings', () => ({
  __esModule: true,
  default: { addResourceBundle: jest.fn(), t: (key: string) => key },
}));
jest.mock('@/android/navigationBar', () => ({
  useNavigationBar: () => ({ buttons: true, inset: 0 }),
  useNavigationBarCanvas: () => undefined,
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/store/useConfigStore', () => ({ useConfigStore: () => ({}) }));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: { activeMode: string }) => unknown) =>
    selector({ activeMode: mockActiveMode }),
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/lib/workflowModeSwitch.android', () => ({ setPrivateMode: jest.fn() }));
let mockReady = false;
let mockProgress: Record<string, number> = {};
const mockDownload = jest.fn(async (_id: string) => {
  mockReady = true;
});
const mockRemove = jest.fn(async (_id: string) => {
  mockReady = false;
});
const mockCancel = jest.fn(async (_id: string) => undefined);
jest.mock('../models', () => {
  const models: Record<string, { kind: string; title: string; bytes: number }> = {
    'meeting-speakers': { kind: 'diarization', title: 'Meeting speakers', bytes: 41797789 },
  };
  return {
    ANDROID_MODELS: models,
    DEFAULT_TEXT_MODEL: 'qwen-small',
    defaultCleanupModel: () => 'openwhispr-text-edit-0.8b-v1-q8_0',
    modelBytes: (id: string) => models[id]?.bytes ?? 0,
    useModelDownloads: (selector: (state: unknown) => unknown) =>
      selector({ progress: mockProgress }),
    modelReady: async () => mockReady,
    modelSupported: () => true,
    downloadAndroidModel: (id: string) => mockDownload(id),
    removeAndroidModel: (id: string) => mockRemove(id),
    cancelAndroidDownload: (id: string) => mockCancel(id),
  };
});
jest.mock('../ui', () => {
  const { View, Pressable, Text } = require('react-native');
  return {
    Card: View,
    Row: ({ title, detail, onPress }: { title: string; detail: string; onPress: () => void }) =>
      require('react').createElement(
        Pressable,
        { onPress },
        require('react').createElement(Text, null, title),
        require('react').createElement(Text, null, detail),
      ),
    Button: ({ label, ...props }: { label: string }) =>
      require('react').createElement(
        Pressable,
        props,
        require('react').createElement(Text, null, label),
      ),
    useUiStyles: () => ({}),
  };
});

import { ModelsContent } from '../ModelsScreen';
import { setPrivateMode } from '@/lib/workflowModeSwitch.android';

beforeEach(() => {
  jest.clearAllMocks();
  mockReady = false;
  mockProgress = {};
  mockActiveMode = 'private';
  jest.mocked(setPrivateMode).mockResolvedValue('switched');
});

it.each([
  ['private', false],
  ['cloud', true],
] as const)('exposes the normal mode switch from %s', async (mode, enabled) => {
  mockActiveMode = mode;
  render(<ModelsContent />);
  const control = screen.getByRole('switch', { name: 'privateMode' });
  expect(control.props.accessibilityState.checked).toBe(!enabled);
  await act(async () => fireEvent(control, 'valueChange', enabled));
  expect(setPrivateMode).toHaveBeenCalledWith(enabled);
});

it('keeps the selected mode and enables retry after a switch fails', async () => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.mocked(setPrivateMode).mockRejectedValue(new Error('Unable to switch mode'));
  render(<ModelsContent />);
  await act(async () =>
    fireEvent(screen.getByRole('switch', { name: 'privateMode' }), 'valueChange', false),
  );
  await waitFor(() =>
    expect(Alert.alert).toHaveBeenCalledWith('errorTitle', 'Unable to switch mode', [
      { text: 'close' },
    ]),
  );
  const control = screen.getByRole('switch', { name: 'privateMode' });
  expect(control.props.accessibilityState.checked).toBe(true);
  expect(control.props.accessibilityState.disabled).toBe(false);
});

it('offers a translated dismissal after a failed download and allows retry', async () => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockDownload.mockRejectedValueOnce(new Error('Localized download failure'));
  const view = render(<ModelsContent />);
  await act(async () => undefined);
  fireEvent.press(view.getByText('Meeting speakers'));
  await act(async () => fireEvent.press(view.getByText('download')));
  expect(Alert.alert).toHaveBeenCalledWith('errorTitle', 'Localized download failure', [
    { text: 'close' },
  ]);
  expect(view.queryByText('removeModel')).toBeNull();
  await act(async () => fireEvent.press(view.getByText('download')));
  expect(mockDownload).toHaveBeenCalledTimes(2);
  expect(view.getByText('removeModel')).toBeTruthy();
});

it('offers the 42 MB speaker package for download and removal without choosing it as speech', async () => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = render(<ModelsContent />);
  await act(async () => undefined);
  expect(view.getByText('42 MB')).toBeTruthy();
  fireEvent.press(view.getByText('Meeting speakers'));
  await act(async () => fireEvent.press(view.getByText('download')));
  expect(mockDownload).toHaveBeenCalledWith('meeting-speakers');
  expect(view.queryByText('choose')).toBeNull();
  expect(view.queryByText('selected')).toBeNull();
  fireEvent.press(view.getByText('removeModel'));
  const buttons = jest.mocked(Alert.alert).mock.calls.at(-1)?.[2];
  await act(async () => buttons?.find((button) => button.style === 'destructive')?.onPress?.());
  expect(mockRemove).toHaveBeenCalledWith('meeting-speakers');
});
it('allows cancelling the speaker-model download', async () => {
  mockProgress = { 'meeting-speakers': 0.4 };
  const view = render(<ModelsContent />);
  await act(async () => fireEvent.press(view.getByText('cancel')));
  expect(mockCancel).toHaveBeenCalledWith('meeting-speakers');
});
