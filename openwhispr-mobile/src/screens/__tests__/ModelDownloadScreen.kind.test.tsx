import React from 'react';
import { fireEventAsync, renderAsync, screen } from '@testing-library/react-native';

let mockParams: { kind?: string; download?: string } = {};
const mockScreenOptions = jest.fn();
jest.mock('expo-router', () => ({
  Stack: {
    Screen: ({ options }: { options: { title: string } }) => {
      mockScreenOptions(options);
      return null;
    },
  },
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ canGoBack: () => true, back: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => ['en'],
}));
jest.mock('@/services/transcription/LocalWhisperService', () => ({
  LocalWhisperService: { isAvailable: jest.fn(() => true) },
}));
jest.mock('@/services/transcription/LocalParakeetService', () => ({
  LocalParakeetService: {
    isAvailable: jest.fn(() => true),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    isAvailable: jest.fn(() => true),
    getAvailability: jest.fn(async () => ({
      parakeetSupported: true,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      ribbon1Downloaded: false,
      whisperDownloaded: false,
    })),
  },
}));
jest.mock('@/services/reasoning/LocalCleanupModelService', () => ({
  getDeviceTotalMemoryBytes: jest.fn(async () => 16 * 1024 * 1024 * 1024),
  LocalCleanupModelService: {
    isAvailable: jest.fn(() => true),
    getDownloadedMap: jest.fn(async () => ({
      'openwhispr-text-edit-0.8b-v1-q8_0': false,
      'openwhispr-text-edit-2b-v1-q4_k_m': false,
      'openwhispr-text-edit-4b-v1-q4_k_m': false,
    })),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));

import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import ModelDownloadScreen from '../ModelDownloadScreen';

const mockStartDownload = jest.fn(async () => undefined);

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  useModelDownloadStore.getState().reset();
  useModelDownloadStore.setState({ startDownload: mockStartDownload });
});

// Text Cleanup and the dictation settings each link here; showing the other kind's models made
// every Download row look like it led to the same list.
it('lists only cleanup models when opened from Text Cleanup', async () => {
  mockParams = { kind: 'cleanup' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('OpenWhispr Text Edit 2B')).toBeTruthy();
  expect(screen.queryByText('Parakeet v2')).toBeNull();
  expect(mockScreenOptions).toHaveBeenCalledWith({ title: 'Text Cleanup Models' });
});

it('lists only speech models when opened from dictation', async () => {
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Parakeet v2')).toBeTruthy();
  expect(screen.queryByText('OpenWhispr Text Edit 2B')).toBeNull();
  expect(mockScreenOptions).toHaveBeenCalledWith({ title: 'Speech Models' });
});

it('starts the model the user tapped Download on, once', async () => {
  mockParams = { kind: 'cleanup', download: 'openwhispr-text-edit-2b-v1-q4_k_m' };
  await renderAsync(<ModelDownloadScreen />);

  expect(mockStartDownload).toHaveBeenCalledTimes(1);
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-text-edit-2b-v1-q4_k_m');
});

// Downloads run one at a time, so a model of the other kind downloading blocks this list.
it('says which unlisted model is downloading instead of starting another', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': { status: 'downloading', progress: 0.02, error: undefined },
    },
  }));
  mockParams = { kind: 'cleanup', download: 'openwhispr-text-edit-2b-v1-q4_k_m' };
  await renderAsync(<ModelDownloadScreen />);

  expect(
    screen.getByText(
      'OpenWhispr Ribbon 1 is downloading. You can download another model when it finishes.',
    ),
  ).toBeTruthy();
  expect(mockStartDownload).not.toHaveBeenCalled();
});

it('keeps an errored download visible instead of auto-restarting when opened from Settings, and lets the user retry', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': {
        status: 'error',
        progress: 0.95,
        error: 'Corrupt ZIP archive: missing end-of-central-directory record',
      },
    },
  }));
  mockParams = { kind: 'speech', download: 'openwhispr-ribbon-1' };
  await renderAsync(<ModelDownloadScreen />);

  expect(
    screen.getByText('Corrupt ZIP archive: missing end-of-central-directory record'),
  ).toBeTruthy();
  expect(mockStartDownload).not.toHaveBeenCalled();

  await fireEventAsync.press(screen.getByLabelText('Download OpenWhispr Ribbon 1'));
  expect(mockStartDownload).toHaveBeenCalledTimes(1);
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-ribbon-1');
});

it('shows a fallback error message when an errored download has an empty error string', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': { status: 'error', progress: 0, error: '' },
    },
  }));
  mockParams = { kind: 'speech', download: 'openwhispr-ribbon-1' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Download failed. Please try again.')).toBeTruthy();
  expect(mockStartDownload).not.toHaveBeenCalled();
});

it('auto-starts a non-downloaded model even if its store status is stale completed', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'parakeet-v2': { status: 'completed', progress: 1 },
    },
  }));
  mockParams = { kind: 'speech', download: 'parakeet-v2' };
  await renderAsync(<ModelDownloadScreen />);

  expect(mockStartDownload).toHaveBeenCalledTimes(1);
  expect(mockStartDownload).toHaveBeenCalledWith('parakeet-v2');
});

it('does not restart a model that is already downloading when opened from Settings', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': { status: 'downloading', progress: 0.35 },
    },
  }));
  mockParams = { kind: 'speech', download: 'openwhispr-ribbon-1' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('35%')).toBeTruthy();
  expect(mockStartDownload).not.toHaveBeenCalled();
});
