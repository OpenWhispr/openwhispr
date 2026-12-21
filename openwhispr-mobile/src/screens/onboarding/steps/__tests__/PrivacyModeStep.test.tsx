import { Platform } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { PrivacyModeStep } from '../PrivacyModeStep';
import { chooseOnboardingMode, saveOnboardingConfig } from '@/lib/onboardingMode';
import { OnboardingError } from '@/lib/onboardingErrors';

let mockSelectedMode: string | null = null;
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (state: unknown) => unknown) =>
    selector({ selectedMode: mockSelectedMode }),
}));
jest.mock('@/lib/onboardingMode', () => ({
  chooseOnboardingMode: jest.fn(),
  saveOnboardingConfig: jest.fn(),
}));
jest.mock('@/lib/deviceLanguages', () => ({
  detectPreferredLanguages: () => ['en-US'],
}));
let mockSavedCleanup: { mode: string } | undefined;
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) =>
    selector({ config: { inference: { cleanup: mockSavedCleanup }, languages: ['en-US'] } }),
}));
let mockReadiness: { status: string; deviceLanguage?: string } = { status: 'ready' };
jest.mock('@/lib/localReasoning', () => ({
  ...jest.requireActual('@/lib/localReasoning'),
  getLocalReasoningReadiness: async () => mockReadiness,
}));
const mockCancelActiveDownloads = jest.fn();
jest.mock('@/store/useModelDownloadStore', () => ({
  useModelDownloadStore: (selector: (state: unknown) => unknown) =>
    selector({ cancelActiveDownloads: mockCancelActiveDownloads }),
}));
jest.mock('@/hooks/useOnboardingStep', () => ({
  useOnboardingStep: () => ({ goBack: jest.fn(), progress: { current: 5, total: 7 } }),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/OpenWhisprMark', () => ({ OpenWhisprMark: () => null }));

const originalPlatform = Platform.OS;
afterEach(() => {
  Platform.OS = originalPlatform;
});
beforeEach(() => {
  Platform.OS = 'ios';
  jest.clearAllMocks();
  mockSelectedMode = null;
  mockReadiness = { status: 'ready' };
  mockSavedCleanup = undefined;
  jest.mocked(saveOnboardingConfig).mockResolvedValue(undefined);
  jest.mocked(chooseOnboardingMode).mockResolvedValue(undefined);
  mockCancelActiveDownloads.mockResolvedValue(undefined);
});

async function renderStep(): Promise<ReturnType<typeof render>> {
  const screen = render(<PrivacyModeStep />);
  await act(async () => {});
  return screen;
}

const CLOUD = 'OpenWhispr Cloud';
const LOCAL = 'Local Mode';

it('lists Cloud first as Recommended with inline detected languages', async () => {
  const screen = await renderStep();
  const [first, second] = screen.getAllByRole('radio');
  expect(first.props.accessibilityLabel).toBe(CLOUD);
  expect(second.props.accessibilityLabel).toBe(LOCAL);
  expect(screen.getByText('Recommended')).toBeTruthy();
  expect(screen.getByText('Detected languages')).toBeTruthy();
  expect(screen.getByText('English (US)')).toBeTruthy();
});

it('shows Apple Intelligence cleanup when available and avoids Settings jargon', async () => {
  mockReadiness = { status: 'ready' };
  const screen = await renderStep();
  expect(screen.getByText('On-device cleanup with Apple Intelligence')).toBeTruthy();
  expect(screen.queryByText(/AI Models/)).toBeNull();
});

it('lets the user search and edit detected languages inline and saves them on continue', async () => {
  const screen = await renderStep();
  fireEvent.press(screen.getByLabelText('Edit spoken languages'));
  fireEvent.changeText(await screen.findByPlaceholderText(/Search .* languages/), 'Spanish');
  fireEvent.press(await screen.findByLabelText('Spanish'));
  fireEvent.press(screen.getByLabelText('Done'));

  expect(screen.getByText('English (US), Spanish')).toBeTruthy();
  fireEvent.press(screen.getByText('Continue with Cloud'));

  await waitFor(() =>
    expect(saveOnboardingConfig).toHaveBeenCalledWith({ languages: ['en-US', 'es'] }),
  );
  expect(chooseOnboardingMode).toHaveBeenCalledWith('cloud', 'privacy-mode');
});

it('normalizes legacy bare en code without duplicating English (US)', async () => {
  const { normalizeLanguageCodes } = require('@/components/onboarding/LanguagesSheet');
  expect(normalizeLanguageCodes(['en'])).toEqual(['en-US']);
  expect(normalizeLanguageCodes(['en', 'en-US', 'es'])).toEqual(['en-US', 'es']);
  expect(normalizeLanguageCodes([])).toEqual(['en-US']);
});

it('commits Local Mode when selected', async () => {
  const screen = await renderStep();
  fireEvent.press(screen.getByLabelText(LOCAL));
  fireEvent.press(screen.getByText('Continue with Local Mode'));
  await waitFor(() => expect(chooseOnboardingMode).toHaveBeenCalledWith('private', 'privacy-mode'));
});

it('stops a Local download left running once Cloud is chosen', async () => {
  mockSelectedMode = 'private';
  const screen = await renderStep();
  fireEvent.press(screen.getByLabelText(CLOUD));
  fireEvent.press(screen.getByText('Continue with Cloud'));
  await waitFor(() => expect(mockCancelActiveDownloads).toHaveBeenCalledTimes(1));
});

it('keeps the choices available after a failed Cloud attempt', async () => {
  jest
    .mocked(chooseOnboardingMode)
    .mockRejectedValueOnce(new OnboardingError('Cloud is unavailable'));
  const screen = await renderStep();
  fireEvent.press(screen.getByText('Continue with Cloud'));
  expect(await screen.findByText('Cloud is unavailable')).toBeTruthy();
  fireEvent.press(screen.getByLabelText(LOCAL));
  fireEvent.press(screen.getByText('Continue with Local Mode'));
  await waitFor(() => expect(chooseOnboardingMode).toHaveBeenCalledWith('private', 'privacy-mode'));
});
