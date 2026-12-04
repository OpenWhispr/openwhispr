import { Linking, Platform } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { GraduationStep } from '../GraduationStep';

const mockFinish = jest.fn();

jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (s: { finish: typeof mockFinish }) => unknown) =>
    selector({ finish: mockFinish }),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  mockFinish.mockResolvedValue(undefined);
  jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(false);
  jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

it('shows keyboard globe-key guidance and app cards on iOS', async () => {
  const screen = render(<GraduationStep />);
  await waitFor(() => expect(Linking.canOpenURL).toHaveBeenCalled());
  expect(screen.getByText(/globe key/i)).toBeTruthy();
  expect(screen.getByText('Messages')).toBeTruthy();
});

it('hides globe-key copy and external app cards on Android and completes in-app', async () => {
  const original = Platform.OS;
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  try {
    const screen = render(<GraduationStep />);
    expect(screen.queryByText(/globe key/i)).toBeNull();
    expect(screen.queryByText('Messages')).toBeNull();
    expect(screen.getByText(/right inside OpenWhispr/i)).toBeTruthy();
    expect(Linking.canOpenURL).not.toHaveBeenCalled();

    fireEvent.press(screen.getByText('Start using OpenWhispr'));
    await waitFor(() => expect(mockFinish).toHaveBeenCalledTimes(1));
    expect(Linking.openURL).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true });
  }
});
