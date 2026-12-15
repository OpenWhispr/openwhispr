import React from 'react';
import { Platform } from 'react-native';
import { fireEvent, render, screen, within } from '@testing-library/react-native';
import type { LocalCleanupAvailability } from '@/lib/localCleanupCatalog';
import type { DownloadableModelKey, ModelDownloadEntry } from '@/store/useModelDownloadStore';

const mockPush = jest.fn();
const mockPickLocalModel = jest.fn().mockResolvedValue(undefined);
let mockAvailability: LocalCleanupAvailability;
let mockAppleReadiness = { status: 'ready', tokenCounting: false };

const IDLE_DOWNLOADS = (): Record<DownloadableModelKey, ModelDownloadEntry> => ({
  'openwhispr-ribbon-1': { status: 'idle', progress: 0 },
  'parakeet-v2': { status: 'idle', progress: 0 },
  'parakeet-v3': { status: 'idle', progress: 0 },
  'whisper-base': { status: 'idle', progress: 0 },
  'openwhispr-text-edit-0.8b-v1-q8_0': { status: 'idle', progress: 0 },
  'openwhispr-text-edit-2b-v1-q4_k_m': { status: 'idle', progress: 0 },
  'openwhispr-text-edit-4b-v1-q4_k_m': { status: 'idle', progress: 0 },
});

let mockDownloads: Record<DownloadableModelKey, ModelDownloadEntry> = IDLE_DOWNLOADS();

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockPush(...args) },
  useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]),
}));
jest.mock('@/store/useModelDownloadStore', () => ({
  useModelDownloadStore: (selector: (state: unknown) => unknown) =>
    selector({ completedCount: 0, downloads: mockDownloads }),
}));
jest.mock('@/services/reasoning/LocalCleanupModelService', () => ({
  resolveLocalCleanupChoice: async () => ({
    availability: mockAvailability,
    appleReadiness: mockAppleReadiness,
  }),
}));
jest.mock('@/lib/workflowModeSwitch', () => ({
  pickLocalModel: (...args: unknown[]) => mockPickLocalModel(...args),
}));

import { OnDeviceCleanupModelSection } from '../OnDeviceCleanupModelSection';

const TEXT_EDIT_2B = 'openwhispr-text-edit-2b-v1-q4_k_m';

function isSelected(title: string): boolean {
  let row = screen.getByText(title).parent;
  while (row && !row.props.accessibilityState) row = row.parent;
  return !!row?.props.accessibilityState?.selected;
}

const originalPlatform = Platform.OS;
afterEach(() => {
  Platform.OS = originalPlatform;
});
beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'ios';
  mockDownloads = IDLE_DOWNLOADS();
  mockAppleReadiness = { status: 'ready', tokenCounting: false };
  mockAvailability = {
    llamaSupported: true,
    downloaded: {
      'openwhispr-text-edit-0.8b-v1-q8_0': false,
      [TEXT_EDIT_2B]: true,
      'openwhispr-text-edit-4b-v1-q4_k_m': false,
    },
    appleFmReady: true,
    totalMemoryBytes: null,
  };
});

it('defaults to Automatic and names the model it is using', async () => {
  render(<OnDeviceCleanupModelSection picked={undefined} />);
  expect(await screen.findByText(/Using OpenWhispr Text Edit 2B\./)).toBeTruthy();
  expect(isSelected('Automatic')).toBe(true);
});

it('picks a downloaded model or Apple Intelligence, and opens the model list for the rest', async () => {
  render(<OnDeviceCleanupModelSection picked={undefined} />);
  fireEvent.press(await screen.findByText('OpenWhispr Text Edit 2B'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('cleanup', TEXT_EDIT_2B);
  fireEvent.press(screen.getByText('Apple Intelligence'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('cleanup', 'apple-fm');
  fireEvent.press(screen.getByText('OpenWhispr Text Edit 4B'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'cleanup', download: 'openwhispr-text-edit-4b-v1-q4_k_m' },
  });
});

it('shows the picked model as selected and can go back to Automatic', async () => {
  render(<OnDeviceCleanupModelSection picked={TEXT_EDIT_2B} />);
  await screen.findByText('OpenWhispr Text Edit 2B');
  expect(isSelected('OpenWhispr Text Edit 2B')).toBe(true);
  expect(isSelected('Automatic')).toBe(false);
  fireEvent.press(screen.getByText('Automatic'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('cleanup', undefined);
});

// A pick that was deleted runs as Automatic, so it is shown that way.
it('shows a deleted pick as Automatic, on Apple Intelligence when nothing is downloaded', async () => {
  mockAvailability.downloaded[TEXT_EDIT_2B] = false;
  render(<OnDeviceCleanupModelSection picked={TEXT_EDIT_2B} />);
  expect(await screen.findByText(/Using Apple Intelligence\./)).toBeTruthy();
  expect(isSelected('Automatic')).toBe(true);
});

it('leaves Apple Intelligence out on Android', async () => {
  Platform.OS = 'android';
  mockAvailability.appleFmReady = false;
  render(<OnDeviceCleanupModelSection picked={undefined} />);
  await screen.findByText('Automatic');
  expect(screen.queryByText(/Apple Intelligence/)).toBeNull();
});

it('shows live download progress and error states on non-downloaded cleanup rows and navigates on press', async () => {
  mockDownloads = {
    ...IDLE_DOWNLOADS(),
    'openwhispr-text-edit-0.8b-v1-q8_0': { status: 'downloading', progress: 0.65 },
    'openwhispr-text-edit-4b-v1-q4_k_m': { status: 'error', progress: 0, error: 'Failed' },
  };
  render(<OnDeviceCleanupModelSection picked={undefined} />);

  function rowFor(title: string) {
    let node = screen.getByText(title).parent;
    while (node && node.props.accessibilityRole !== 'button') node = node.parent;
    return node!;
  }

  await screen.findByText('OpenWhispr Text Edit 0.8B');
  expect(within(rowFor('OpenWhispr Text Edit 0.8B')).getByText('65%')).toBeTruthy();
  expect(within(rowFor('OpenWhispr Text Edit 4B')).getByText('Failed')).toBeTruthy();

  fireEvent.press(screen.getByText('OpenWhispr Text Edit 0.8B'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'cleanup', download: 'openwhispr-text-edit-0.8b-v1-q8_0' },
  });

  fireEvent.press(screen.getByText('OpenWhispr Text Edit 4B'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'cleanup', download: 'openwhispr-text-edit-4b-v1-q4_k_m' },
  });
});

describe('when GGUF cleanup is unavailable (llamaSupported: false)', () => {
  beforeEach(() => {
    mockAvailability = {
      llamaSupported: false,
      downloaded: {
        'openwhispr-text-edit-0.8b-v1-q8_0': false,
        [TEXT_EDIT_2B]: false,
        'openwhispr-text-edit-4b-v1-q4_k_m': false,
      },
      appleFmReady: true,
      totalMemoryBytes: null,
    };
  });

  it('shows a single non-redundant Apple Intelligence description on supported iOS', async () => {
    render(<OnDeviceCleanupModelSection picked={undefined} />);
    expect(await screen.findByText('Using Apple Intelligence on this iPhone.')).toBeTruthy();
  });

  it('shows the hardware-specific message on unsupported iPhones instead of asking to enable it', async () => {
    mockAvailability.appleFmReady = false;
    mockAppleReadiness = { status: 'unsupportedDevice', tokenCounting: false };
    render(<OnDeviceCleanupModelSection picked={undefined} />);
    const matches = await screen.findAllByText(
      'On-Device AI needs an iPhone with Apple Intelligence (iPhone 15 Pro or later).',
    );
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/Enable Apple Intelligence/)).toBeNull();
  });

  it('shows a single unavailable sentence on Android', async () => {
    Platform.OS = 'android';
    mockAvailability.appleFmReady = false;
    mockAppleReadiness = { status: 'unsupportedOS', tokenCounting: false };
    render(<OnDeviceCleanupModelSection picked={undefined} />);
    expect(await screen.findByText('On-device cleanup is currently unavailable.')).toBeTruthy();
  });
});
