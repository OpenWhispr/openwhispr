import React from 'react';
import { Alert } from 'react-native';
import { act, fireEventAsync, renderAsync, screen } from '@testing-library/react-native';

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
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => ['en'],
}));
jest.mock('@/lib/alerts', () => ({
  confirmDestructive: jest.fn((_title: string, _message: string, onConfirm: () => unknown) => {
    onConfirm();
  }),
}));
jest.mock('@/services/transcription/LocalWhisperService', () => ({
  LocalWhisperService: {
    isAvailable: jest.fn(() => true),
    deleteModel: jest.fn(async () => undefined),
  },
}));
jest.mock('@/services/transcription/LocalParakeetService', () => ({
  LocalParakeetService: {
    isAvailable: jest.fn(() => true),
    stagedDownloadBytes: jest.fn(async () => 0),
    deleteModel: jest.fn(async () => undefined),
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
    clearOrphanedStagedDownloads: jest.fn(async () => undefined),
    getLegacyCleanupFileSizes: jest.fn(async () => ({
      'openwhispr-text-edit-0.8b-v1-q8_0': 0,
      'openwhispr-text-edit-2b-v1-q4_k_m': 0,
      'openwhispr-text-edit-4b-v1-q4_k_m': 0,
    })),
    deleteModel: jest.fn(async () => undefined),
  },
}));

import {
  getDeviceTotalMemoryBytes,
  LocalCleanupModelService,
} from '@/services/reasoning/LocalCleanupModelService';
import { LocalParakeetService } from '@/services/transcription/LocalParakeetService';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import { useModelDownloadStore } from '@/store/useModelDownloadStore';
import ModelDownloadScreen from '../ModelDownloadScreen';

const mockStartDownload = jest.fn(async () => undefined);
const mockCancelDownload = jest.fn(async () => undefined);
const mockTranscription = LocalTranscriptionService as jest.Mocked<
  typeof LocalTranscriptionService
>;
const mockParakeet = LocalParakeetService as jest.Mocked<typeof LocalParakeetService>;
const mockCleanup = LocalCleanupModelService as jest.Mocked<typeof LocalCleanupModelService>;
const mockGetDeviceTotalMemoryBytes = getDeviceTotalMemoryBytes as jest.MockedFunction<
  typeof getDeviceTotalMemoryBytes
>;

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  mockTranscription.isAvailable.mockReturnValue(true);
  mockCleanup.isAvailable.mockReturnValue(true);
  mockGetDeviceTotalMemoryBytes.mockResolvedValue(16 * 1024 * 1024 * 1024);
  mockTranscription.getAvailability.mockResolvedValue({
    parakeetSupported: true,
    parakeetV2Downloaded: false,
    parakeetV3Downloaded: false,
    ribbon1Downloaded: false,
    whisperDownloaded: false,
  });
  mockParakeet.stagedDownloadBytes.mockResolvedValue(0);
  useModelDownloadStore.getState().reset();
  useModelDownloadStore.setState({
    startDownload: mockStartDownload,
    cancelDownload: mockCancelDownload,
  });
});

// Text Cleanup and the dictation settings each link here; showing the other kind's models made
// every Download row look like it led to the same list.
it('lists only cleanup models when opened from Text Cleanup without RAM badges or Done button', async () => {
  mockParams = { kind: 'cleanup' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Recommended')).toBeTruthy();
  expect(screen.getByText('Other Models')).toBeTruthy();
  expect(screen.getByText('OpenWhispr Text Edit 2B')).toBeTruthy();
  expect(screen.getByText('Download · 1.19 GB')).toBeTruthy();
  expect(screen.getByText('OpenWhispr Text Edit 0.8B')).toBeTruthy();
  expect(screen.getByText('OpenWhispr Text Edit 4B')).toBeTruthy();
  expect(screen.getAllByText('Get')).toHaveLength(2);
  expect(screen.queryByText('Parakeet v2')).toBeNull();
  expect(screen.queryByText(/GB\+ RAM/i)).toBeNull();
  expect(screen.queryByText('Done')).toBeNull();
  expect(mockScreenOptions).toHaveBeenCalledWith({ title: 'Text Cleanup Models' });
});

it('lists only speech models when opened from dictation with a Recommended hero and Other Models list', async () => {
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Recommended')).toBeTruthy();
  expect(screen.getByText('Other Models')).toBeTruthy();
  expect(screen.getByText('OpenWhispr Ribbon 1')).toBeTruthy();
  expect(screen.getByText('Download · 606.0 MB')).toBeTruthy();
  expect(screen.getByText('Parakeet v2')).toBeTruthy();
  expect(screen.getAllByText('Get')).toHaveLength(3);
  expect(screen.queryByText('OpenWhispr Text Edit 2B')).toBeNull();
  expect(screen.queryByText(/Neural Engine · Fastest/i)).toBeNull();
  expect(screen.queryByText('Done')).toBeNull();
  expect(mockScreenOptions).toHaveBeenCalledWith({ title: 'Speech Models' });
});

it('starts the model the user tapped Download on, once, without a low-RAM alert', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert');
  mockParams = { kind: 'cleanup', download: 'openwhispr-text-edit-4b-v1-q4_k_m' };
  await renderAsync(<ModelDownloadScreen />);

  expect(alertSpy).not.toHaveBeenCalled();
  expect(mockStartDownload).toHaveBeenCalledTimes(1);
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-text-edit-4b-v1-q4_k_m');
  alertSpy.mockRestore();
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

  await fireEventAsync.press(screen.getByText('Try Again'));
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

it('does not restart a model that is already downloading and shows progress, background note, and cancel', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': { status: 'downloading', progress: 0.35 },
    },
  }));
  mockParams = { kind: 'speech', download: 'openwhispr-ribbon-1' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Downloading · 35%')).toBeTruthy();
  expect(screen.getByText(/of 530 MB · Keep app open while downloading/)).toBeTruthy();
  expect(mockStartDownload).not.toHaveBeenCalled();

  await fireEventAsync.press(screen.getByLabelText('Cancel OpenWhispr Ribbon 1 download'));
  expect(mockCancelDownload).toHaveBeenCalledWith('openwhispr-ribbon-1');
});

it('shows verifying and preparing stages for active hero downloads', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'openwhispr-ribbon-1': { status: 'downloading', progress: 0.95 },
    },
  }));
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Verifying & unpacking…')).toBeTruthy();
  expect(screen.getByText('Extracting model weights')).toBeTruthy();

  await act(async () => {
    useModelDownloadStore.setState((state) => ({
      downloads: {
        ...state.downloads,
        'openwhispr-ribbon-1': { status: 'preparing', progress: 1 },
      },
    }));
  });

  expect(screen.getByText('Preparing model for your device…')).toBeTruthy();
  expect(screen.getByText('One-time setup')).toBeTruthy();
});

it('shows Downloaded and Delete controls for installed hero and secondary models', async () => {
  mockTranscription.getAvailability.mockResolvedValue({
    parakeetSupported: true,
    parakeetV2Downloaded: true,
    parakeetV3Downloaded: false,
    ribbon1Downloaded: true,
    whisperDownloaded: false,
  });
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getAllByText('Downloaded')).toHaveLength(2);
  expect(screen.getByText('443.0 MB')).toBeTruthy();

  await fireEventAsync.press(screen.getByLabelText('Delete OpenWhispr Ribbon 1'));
  expect(mockParakeet.deleteModel).toHaveBeenCalledWith('ribbon-1');

  await fireEventAsync.press(screen.getByLabelText('Delete Parakeet v2'));
  expect(mockParakeet.deleteModel).toHaveBeenCalledWith('v2');
});

it('recommends 0.8B as the hero on sub-8 GB devices without showing RAM badges or alerts', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert');
  mockGetDeviceTotalMemoryBytes.mockResolvedValue(6 * 1024 * 1024 * 1024);
  mockParams = { kind: 'cleanup' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Download · 774.2 MB')).toBeTruthy();
  expect(screen.queryByText(/GB\+ RAM/i)).toBeNull();

  await fireEventAsync.press(screen.getByLabelText('Download OpenWhispr Text Edit 4B'));
  expect(alertSpy).not.toHaveBeenCalled();
  expect(mockStartDownload).toHaveBeenCalledWith('openwhispr-text-edit-4b-v1-q4_k_m');
  alertSpy.mockRestore();
});

it('shows active progress and cancel on a secondary model row', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'parakeet-v2': { status: 'downloading', progress: 0.42 },
    },
  }));
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Downloading · 42%')).toBeTruthy();
  expect(screen.getByText(/of 443 MB · Keep app open while downloading/)).toBeTruthy();

  await fireEventAsync.press(screen.getByLabelText('Cancel Parakeet v2 download'));
  expect(mockCancelDownload).toHaveBeenCalledWith('parakeet-v2');
});

it('omits Other Models when only one speech model is available (Android)', async () => {
  mockTranscription.getAvailability.mockResolvedValue({
    parakeetSupported: false,
    parakeetV2Downloaded: false,
    parakeetV3Downloaded: false,
    ribbon1Downloaded: false,
    whisperDownloaded: false,
  });
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Recommended')).toBeTruthy();
  expect(screen.getByText('Whisper base')).toBeTruthy();
  expect(screen.getByText('Download · 142.0 MB')).toBeTruthy();
  expect(screen.queryByText('Other Models')).toBeNull();
});

it('renders the unavailable fallback card when no native model modules are linked', async () => {
  mockTranscription.isAvailable.mockReturnValue(false);
  mockCleanup.isAvailable.mockReturnValue(false);
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('On-device models are not available')).toBeTruthy();
});

it('shows a persistent error callout with Try Again on secondary models', async () => {
  useModelDownloadStore.setState((state) => ({
    downloads: {
      ...state.downloads,
      'parakeet-v2': { status: 'error', progress: 0.4, error: 'Network connection lost' },
    },
  }));
  mockParams = { kind: 'speech' };
  await renderAsync(<ModelDownloadScreen />);

  expect(screen.getByText('Network connection lost')).toBeTruthy();
  await fireEventAsync.press(screen.getByLabelText('Retry Parakeet v2'));
  expect(mockStartDownload).toHaveBeenCalledWith('parakeet-v2');
});

it('renders a collapsible "Which model do I need?" disclosure footer', async () => {
  mockParams = { kind: 'cleanup' };
  await renderAsync(<ModelDownloadScreen />);

  const toggle = screen.getByText('Which model do I need?');
  expect(screen.queryByText(/0\.8B is the fastest and smallest/)).toBeNull();

  await fireEventAsync.press(toggle);
  expect(screen.getByText(/0\.8B is the fastest and smallest/)).toBeTruthy();

  await fireEventAsync.press(toggle);
  expect(screen.queryByText(/0\.8B is the fastest and smallest/)).toBeNull();
});

describe('when GGUF cleanup is disabled', () => {
  let gateSpy: jest.SpyInstance;

  beforeEach(() => {
    const { Platform } = require('react-native');
    const localCleanupCatalog = require('@/lib/localCleanupCatalog');
    gateSpy = jest
      .spyOn(localCleanupCatalog, 'isLocalCleanupGgufEnabled')
      .mockImplementation(() => Platform.OS !== 'ios');
    mockCleanup.isAvailable.mockReturnValue(false);
  });

  afterEach(() => {
    gateSpy.mockRestore();
  });

  it('hides OpenWhispr Text Edit options and GGUF help copy in unfiltered view', async () => {
    mockParams = {};
    await renderAsync(<ModelDownloadScreen />);

    expect(screen.queryByText(/OpenWhispr Text Edit/)).toBeNull();
    expect(mockCleanup.clearOrphanedStagedDownloads).toHaveBeenCalled();
    await fireEventAsync.press(screen.getByText('Which model do I need?'));
    expect(screen.getByText(/One speech model is enough/)).toBeTruthy();
    expect(screen.queryByText(/0\.8B is the fastest and smallest/)).toBeNull();
    expect(mockCleanup.stagedDownloadBytes).not.toHaveBeenCalled();
  });

  it('skips cleanup disk inspection and orphan sweep on ?kind=speech', async () => {
    mockParams = { kind: 'speech' };
    await renderAsync(<ModelDownloadScreen />);

    expect(mockCleanup.getDownloadedMap).not.toHaveBeenCalled();
    expect(mockCleanup.getLegacyCleanupFileSizes).not.toHaveBeenCalled();
    expect(mockCleanup.clearOrphanedStagedDownloads).not.toHaveBeenCalled();
  });

  it('shows user-facing empty copy on ?kind=cleanup when no legacy GGUFs exist', async () => {
    mockParams = { kind: 'cleanup' };
    await renderAsync(<ModelDownloadScreen />);

    expect(screen.getByText('No unused cleanup models')).toBeTruthy();
    expect(
      screen.getByText('On-device text cleanup models are currently unavailable.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Build the app with native modules/)).toBeNull();
  });

  it('surfaces installed or truncated GGUFs under Unused Cleanup Models for deletion', async () => {
    const truncatedBytes = 500 * 1024 * 1024;
    mockCleanup.getLegacyCleanupFileSizes
      .mockResolvedValueOnce({
        'openwhispr-text-edit-0.8b-v1-q8_0': truncatedBytes,
        'openwhispr-text-edit-2b-v1-q4_k_m': 0,
        'openwhispr-text-edit-4b-v1-q4_k_m': 0,
      })
      .mockResolvedValueOnce({
        'openwhispr-text-edit-0.8b-v1-q8_0': 0,
        'openwhispr-text-edit-2b-v1-q4_k_m': 0,
        'openwhispr-text-edit-4b-v1-q4_k_m': 0,
      });
    useModelDownloadStore.setState((state) => ({
      downloads: {
        ...state.downloads,
        'openwhispr-ribbon-1': { status: 'downloading', progress: 0.4 },
      },
    }));
    mockParams = { kind: 'cleanup' };
    await renderAsync(<ModelDownloadScreen />);

    expect(screen.getByText('Unused Cleanup Models')).toBeTruthy();
    expect(screen.queryByText(/Recommended/)).toBeNull();
    expect(screen.queryByText(/You can download another model when it finishes/)).toBeNull();
    expect(screen.queryByText('Which model do I need?')).toBeNull();
    expect(screen.getByText('OpenWhispr Text Edit 0.8B')).toBeTruthy();
    expect(screen.getByText('500.0 MB')).toBeTruthy();
    expect(screen.queryByText('OpenWhispr Text Edit 2B')).toBeNull();
    expect(screen.queryByText('OpenWhispr Text Edit 4B')).toBeNull();

    await fireEventAsync.press(screen.getByLabelText('Delete OpenWhispr Text Edit 0.8B'));
    expect(mockCleanup.deleteModel).toHaveBeenCalledWith('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(screen.getByText('No unused cleanup models')).toBeTruthy();
  });

  it('keeps speech help copy in unfiltered view even when a legacy GGUF is installed', async () => {
    mockCleanup.getLegacyCleanupFileSizes.mockResolvedValueOnce({
      'openwhispr-text-edit-0.8b-v1-q8_0': 500 * 1024 * 1024,
      'openwhispr-text-edit-2b-v1-q4_k_m': 0,
      'openwhispr-text-edit-4b-v1-q4_k_m': 0,
    });
    mockParams = {};
    await renderAsync(<ModelDownloadScreen />);

    expect(screen.getByText('Unused Cleanup Models')).toBeTruthy();
    expect(screen.queryByText('Text Cleanup · Recommended')).toBeNull();
    await fireEventAsync.press(screen.getByText('Which model do I need?'));
    expect(screen.getByText(/One speech model is enough/)).toBeTruthy();
    expect(screen.queryByText(/0\.8B is the fastest and smallest/)).toBeNull();
  });

  it('hides the model picker help footer when unfiltered view only has unused legacy GGUFs', async () => {
    mockTranscription.isAvailable.mockReturnValueOnce(false);
    mockCleanup.getLegacyCleanupFileSizes.mockResolvedValueOnce({
      'openwhispr-text-edit-0.8b-v1-q8_0': 500 * 1024 * 1024,
      'openwhispr-text-edit-2b-v1-q4_k_m': 0,
      'openwhispr-text-edit-4b-v1-q4_k_m': 0,
    });
    mockParams = {};
    await renderAsync(<ModelDownloadScreen />);

    expect(screen.getByText('Unused Cleanup Models')).toBeTruthy();
    expect(screen.queryByText('Which model do I need?')).toBeNull();
  });

  it('still renders speech models if reading legacy cleanup files fails', async () => {
    mockCleanup.getLegacyCleanupFileSizes.mockRejectedValueOnce(new Error('disk error'));
    const alertSpy = jest.spyOn(Alert, 'alert');
    try {
      mockParams = {};
      await renderAsync(<ModelDownloadScreen />);
      expect(screen.getByText('OpenWhispr Ribbon 1')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('leaves Android cleanup model downloads unaffected', async () => {
    const { Platform } = require('react-native');
    const originalOS = Platform.OS;
    Platform.OS = 'android';
    mockCleanup.isAvailable.mockReturnValue(true);
    try {
      mockParams = { kind: 'cleanup' };
      await renderAsync(<ModelDownloadScreen />);
      expect(screen.getByText('OpenWhispr Text Edit 2B')).toBeTruthy();
      expect(screen.queryByText('Unused Cleanup Models')).toBeNull();
      expect(mockCleanup.clearOrphanedStagedDownloads).not.toHaveBeenCalled();
      expect(mockCleanup.getLegacyCleanupFileSizes).not.toHaveBeenCalled();
    } finally {
      Platform.OS = originalOS;
    }
  });
});
