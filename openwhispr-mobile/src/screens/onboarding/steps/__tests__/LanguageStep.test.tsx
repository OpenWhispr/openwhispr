import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { LanguageStep, normalizeLanguageCodes } from '../LanguageStep';
import { saveOnboardingConfig } from '@/lib/onboardingMode';

const mockNext = jest.fn();
const mockBack = jest.fn();

jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/lib/utils', () => ({ ...jest.requireActual('@/lib/utils'), safeHaptics: jest.fn() }));
jest.mock('@/lib/onboardingMode', () => ({ saveOnboardingConfig: jest.fn() }));
jest.mock('@/lib/deviceLanguages', () => ({ detectPreferredLanguages: () => ['en-US'] }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: unknown) => unknown) => selector({ config: { languages: [] } }),
}));
jest.mock('@/hooks/useOnboardingStep', () => ({
  useOnboardingStep: () => ({
    goNext: mockNext,
    goBack: mockBack,
    progress: { current: 5, total: 9 },
  }),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(saveOnboardingConfig).mockResolvedValue(undefined);
  mockNext.mockResolvedValue(undefined);
});

it('pre-selects detected device language and advances in one tap', async () => {
  const screen = render(<LanguageStep />);

  expect(screen.getByText('Choose your languages')).toBeTruthy();
  fireEvent.press(screen.getByText('Continue in English (US)'));

  await waitFor(() => expect(saveOnboardingConfig).toHaveBeenCalledWith({ languages: ['en-US'] }));
  expect(mockNext).toHaveBeenCalledTimes(1);
});

it('lets the user search and add additional languages before continuing', async () => {
  const screen = render(<LanguageStep />);

  fireEvent.changeText(screen.getByPlaceholderText(/Search .* languages/), 'Spanish');
  fireEvent.press(screen.getByLabelText('Spanish'));

  fireEvent.press(screen.getByText('Continue with 2 languages'));
  await waitFor(() =>
    expect(saveOnboardingConfig).toHaveBeenCalledWith({ languages: ['en-US', 'es'] }),
  );
  expect(mockNext).toHaveBeenCalledTimes(1);
});

it('normalizes legacy bare en code without duplicating English (US)', () => {
  expect(normalizeLanguageCodes(['en'])).toEqual(['en-US']);
  expect(normalizeLanguageCodes(['en', 'en-US', 'es'])).toEqual(['en-US', 'es']);
  expect(normalizeLanguageCodes([])).toEqual(['en-US']);
});
