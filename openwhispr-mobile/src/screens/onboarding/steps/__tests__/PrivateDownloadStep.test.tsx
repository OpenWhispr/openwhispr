import type React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
interface MockShellProps {
  ctaLabel?: string;
  ctaDisabled?: boolean;
  onCta?: () => void;
  secondaryCtaLabel?: string;
  onSecondaryCta?: () => void;
  children?: React.ReactNode;
}
jest.mock('@/components/onboarding/OnboardingShell', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    OnboardingShell: ({
      ctaLabel,
      ctaDisabled,
      onCta,
      secondaryCtaLabel,
      onSecondaryCta,
      children,
    }: MockShellProps) => (
      <View>
        {children}
        {ctaLabel && onCta ? (
          <Pressable
            onPress={ctaDisabled ? undefined : onCta}
            accessibilityRole="button"
            accessibilityState={{ disabled: ctaDisabled }}
          >
            <Text>{ctaLabel}</Text>
          </Pressable>
        ) : null}
        {secondaryCtaLabel ? (
          <Pressable onPress={onSecondaryCta} accessibilityRole="button">
            <Text>{secondaryCtaLabel}</Text>
          </Pressable>
        ) : null}
      </View>
    ),
  };
});
jest.mock('@/lib/onboardingMode', () => ({ chooseOnboardingMode: jest.fn(async () => undefined) }));
jest.mock('@/lib/privateMode', () => ({ getPrivateModeUnavailableMessage: () => '' }));
let mockLanguages = ['en'];
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => mockLanguages,
}));
const mockGoNext = jest.fn(async () => undefined);
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (s: unknown) => unknown) =>
    selector({ goNext: mockGoNext, goBack: jest.fn() }),
  getStepProgress: () => ({ current: 6, total: 8 }),
}));
jest.mock('@/store/useConfigStore', () => {
  const state = { updateConfig: jest.fn(async () => undefined) };
  return {
    useConfigStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
  };
});
jest.mock('expo-file-system/legacy', () => ({
  getFreeDiskStorageAsync: jest.fn(async () => 64 * 1024 * 1024 * 1024),
}));
jest.mock('@/services/transcription/LocalWhisperService', () => ({
  LocalWhisperService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
  },
}));
jest.mock('@/services/transcription/LocalParakeetService', () => ({
  LocalParakeetService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
    prepare: jest.fn(async () => undefined),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    isAvailable: jest.fn(() => true),
    getAvailability: jest.fn(async () => ({
      parakeetSupported: true,
      ribbon1Downloaded: false,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    })),
  },
}));

import { chooseOnboardingMode } from '@/lib/onboardingMode';
import { LocalParakeetService } from '@/services/transcription/LocalParakeetService';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import {
  useModelDownloadStore,
  type LocalModelKey,
  type ModelDownloadEntry,
} from '@/store/useModelDownloadStore';
import { PrivateDownloadStep } from '../PrivateDownloadStep';

const mockChooseMode = jest.mocked(chooseOnboardingMode);
const realDownloadActions = {
  startDownload: useModelDownloadStore.getState().startDownload,
  cancelDownload: useModelDownloadStore.getState().cancelDownload,
};
const mockStartDownload = jest.fn(async () => undefined);
const mockCancelDownload = jest.fn(async () => undefined);

const setDownload = (key: LocalModelKey, entry: ModelDownloadEntry): void =>
  useModelDownloadStore.setState((state) => ({
    downloads: { ...state.downloads, [key]: entry },
  }));

beforeEach(() => {
  jest.clearAllMocks();
  mockLanguages = ['en'];
  jest.mocked(LocalTranscriptionService.isAvailable).mockReturnValue(true);
  useModelDownloadStore.getState().reset();
  useModelDownloadStore.setState({
    startDownload: mockStartDownload,
    cancelDownload: mockCancelDownload,
  });
});

it('lets the user continue immediately while downloading without blocking setup', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'downloading', progress: 0.25 });
  render(<PrivateDownloadStep />);
  await screen.findByText('OpenWhispr Ribbon 1');

  fireEvent.press(screen.getByText('Continue while downloading'));

  await waitFor(() => expect(mockChooseMode).toHaveBeenCalledWith('private', 'private-download'));
  expect(mockCancelDownload).not.toHaveBeenCalled();
});

it('reasserts Local before continuing with a completed model', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'completed', progress: 1 });
  render(<PrivateDownloadStep />);
  fireEvent.press(await screen.findByText('Continue with Local Mode'));
  await waitFor(() => expect(mockChooseMode).toHaveBeenCalledWith('private', 'private-download'));
});

it('reclaims a partial download when switching back to Cloud', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.4, error: 'Network lost' });
  render(<PrivateDownloadStep />);
  await screen.findByText('OpenWhispr Ribbon 1');
  expect(screen.getByText('Download paused')).toBeTruthy();
  expect(screen.queryByText('Downloading in background…')).toBeNull();

  fireEvent.press(screen.getByText('Switch back to Cloud'));

  await waitFor(() => expect(mockCancelDownload).toHaveBeenCalledWith('openwhispr-ribbon-1'));
  expect(mockChooseMode).toHaveBeenCalledWith('cloud', 'private-download');
});

it('keeps a completed model when switching to Cloud', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'completed', progress: 1 });
  render(<PrivateDownloadStep />);
  await screen.findByText('OpenWhispr Ribbon 1');

  fireEvent.press(screen.getByText('Use Cloud instead'));

  await waitFor(() => expect(mockChooseMode).toHaveBeenCalledWith('cloud', 'private-download'));
  expect(mockCancelDownload).not.toHaveBeenCalled();
});

it('restarts the download from the Try again link after an error', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.4, error: 'Network lost' });
  render(<PrivateDownloadStep />);

  fireEvent.press(await screen.findByText('Try again'));
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-ribbon-1');
});

it('replaces a stale download when going back changed the recommended model', async () => {
  useModelDownloadStore.setState(realDownloadActions);
  setDownload('parakeet-v2', { status: 'downloading', progress: 0.3 });
  mockLanguages = ['en', 'es'];

  render(<PrivateDownloadStep />);

  await screen.findByText('OpenWhispr Ribbon 1');
  await waitFor(() =>
    expect(LocalParakeetService.downloadModel).toHaveBeenCalledWith(
      'ribbon-1',
      expect.any(Function),
    ),
  );
  expect(LocalParakeetService.cancelModelDownload).toHaveBeenCalledWith('v2');
});

it('does not start the new download once the user has left the step', async () => {
  useModelDownloadStore.setState(realDownloadActions);
  setDownload('parakeet-v2', { status: 'downloading', progress: 0.3 });
  mockLanguages = ['en', 'es'];
  let finishCancel!: () => void;
  jest
    .mocked(LocalParakeetService.cancelModelDownload)
    .mockImplementationOnce(() => new Promise<void>((resolve) => (finishCancel = resolve)));

  const view = render(<PrivateDownloadStep />);
  await waitFor(() => expect(LocalParakeetService.cancelModelDownload).toHaveBeenCalledWith('v2'));
  view.unmount();
  await act(async () => finishCancel());

  expect(LocalParakeetService.downloadModel).not.toHaveBeenCalled();
});
