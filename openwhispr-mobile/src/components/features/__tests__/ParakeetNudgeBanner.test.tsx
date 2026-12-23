import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { ParakeetNudgeBanner } from '../ParakeetNudgeBanner';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import type { LocalEngineAvailability } from '@/services/transcription/localEngine';
import {
  useModelDownloadStore,
  type DownloadableModelKey,
  type ModelDownloadEntry,
} from '@/store/useModelDownloadStore';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (href: unknown) => mockPush(href) },
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/lib/deviceLanguages', () => ({ detectPreferredLanguages: () => ['en-US'] }));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => ['en-US'],
}));

let mockActiveMode: 'cloud' | 'private' = 'private';
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (s: { activeMode: typeof mockActiveMode }) => unknown) =>
    selector({ activeMode: mockActiveMode }),
}));

const mockConfig = { defaultMode: 'private' as const, languages: ['en-US'] };
const mockUpdateConfig = jest.fn();
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({
      config: mockConfig,
      updateConfig: mockUpdateConfig,
    }),
}));

jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    getAvailability: jest.fn(),
  },
}));

const realReset = useModelDownloadStore.getState().reset;
const mockStartDownload = jest.fn(async () => undefined);
const mockResetDownload = jest.fn();

const setDownload = (key: DownloadableModelKey, entry: ModelDownloadEntry): void =>
  useModelDownloadStore.setState((state) => ({
    downloads: { ...state.downloads, [key]: entry },
  }));

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveMode = 'private';
  realReset();
  useModelDownloadStore.setState({
    startDownload: mockStartDownload,
    reset: mockResetDownload,
    completedCount: 0,
  });
  jest.mocked(LocalTranscriptionService.getAvailability).mockResolvedValue({
    parakeetSupported: true,
    parakeetV2Downloaded: false,
    parakeetV3Downloaded: false,
    parakeet110mDownloaded: false,
    ribbon1Downloaded: false,
    whisperDownloaded: false,
  });
});

it('renders nothing in Cloud mode even when a speech download has an error', () => {
  mockActiveMode = 'cloud';
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.2, error: 'Disk full' });

  const { toJSON } = render(<ParakeetNudgeBanner />);
  expect(toJSON()).toBeNull();
});

it('prioritizes an active Parakeet 110M download over an older failed model error', () => {
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.1, error: 'Not enough space' });
  setDownload('parakeet-110m', { status: 'downloading', progress: 0.42 });

  render(<ParakeetNudgeBanner />);

  expect(screen.getByText('Downloading Parakeet 110M…')).toBeTruthy();
  expect(screen.getByText('42% complete')).toBeTruthy();
  expect(screen.queryByText(/download failed/i)).toBeNull();
});

it('suppresses a stale failed model banner once Parakeet 110M covers the language', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.1, error: 'Not enough space' });
  jest.mocked(LocalTranscriptionService.getAvailability).mockResolvedValue({
    parakeetSupported: true,
    parakeetV2Downloaded: false,
    parakeetV3Downloaded: false,
    parakeet110mDownloaded: true,
    ribbon1Downloaded: false,
    whisperDownloaded: false,
  });

  render(<ParakeetNudgeBanner />);

  await waitFor(() => expect(screen.queryByText(/download failed/i)).toBeNull());
});

it('offers Retry, Choose model, and Dismiss when a download fails and no model covers the language', async () => {
  setDownload('openwhispr-ribbon-1', { status: 'error', progress: 0.1, error: 'Connection lost' });

  render(<ParakeetNudgeBanner />);
  await act(async () => {
    await Promise.resolve();
  });

  expect(screen.getByText('OpenWhispr Ribbon 1 download failed')).toBeTruthy();
  fireEvent.press(screen.getByText('Retry'));
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-ribbon-1');

  fireEvent.press(screen.getByText('Choose model'));
  expect(mockPush).toHaveBeenCalled();

  fireEvent.press(screen.getByLabelText('Dismiss download error'));
  expect(mockResetDownload).toHaveBeenCalledWith('openwhispr-ribbon-1');
});

it('does not flash stale On-device model needed when a download finishes', async () => {
  let resolveAvailability!: (value: LocalEngineAvailability) => void;
  jest.mocked(LocalTranscriptionService.getAvailability).mockImplementation(
    () =>
      new Promise<LocalEngineAvailability>((resolve) => {
        resolveAvailability = resolve;
      }),
  );

  setDownload('openwhispr-ribbon-1', { status: 'preparing', progress: 1 });
  const view = render(<ParakeetNudgeBanner />);
  expect(screen.getByText('Preparing OpenWhispr Ribbon 1…')).toBeTruthy();

  act(() => {
    useModelDownloadStore.setState((state) => ({
      completedCount: state.completedCount + 1,
      downloads: {
        ...state.downloads,
        'openwhispr-ribbon-1': { status: 'completed', progress: 1 },
      },
    }));
  });

  // Before availability resolves, the banner should not flash "On-device model needed".
  expect(screen.queryByText('On-device model needed')).toBeNull();

  await act(async () => {
    resolveAvailability({
      parakeetSupported: true,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      parakeet110mDownloaded: false,
      ribbon1Downloaded: true,
      whisperDownloaded: false,
    });
  });

  expect(view.toJSON()).toBeNull();
});
