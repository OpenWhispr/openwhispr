import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react-native';
import type { DownloadableModelKey, ModelDownloadEntry } from '@/store/useModelDownloadStore';

const mockPush = jest.fn();
const mockPickLocalModel = jest.fn().mockResolvedValue(undefined);
let mockLanguages: string[] = ['en'];
let mockAvailability = {
  parakeetSupported: true,
  parakeetV2Downloaded: true,
  parakeetV3Downloaded: true,
  whisperDownloaded: false,
};

const IDLE_DOWNLOADS = (): Record<DownloadableModelKey, ModelDownloadEntry> => ({
  'openwhispr-ribbon-1': { status: 'idle', progress: 0 },
  'parakeet-v2': { status: 'idle', progress: 0 },
  'parakeet-v3': { status: 'idle', progress: 0 },
  'gigaam-v4-ctc': { status: 'idle', progress: 0 },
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
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => mockLanguages,
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: { getAvailability: async () => mockAvailability },
}));
jest.mock('@/lib/workflowModeSwitch', () => ({
  pickLocalModel: (...args: unknown[]) => mockPickLocalModel(...args),
}));

import { OnDeviceModelSection } from '../OnDeviceModelSection';

function isSelected(title: string): boolean {
  let row = screen.getByText(title).parent;
  while (row && !row.props.accessibilityState) row = row.parent;
  return !!row?.props.accessibilityState?.selected;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLanguages = ['en'];
  mockDownloads = IDLE_DOWNLOADS();
  mockAvailability = {
    parakeetSupported: true,
    parakeetV2Downloaded: true,
    parakeetV3Downloaded: true,
    whisperDownloaded: false,
  };
});

it('offers the language list for multi-language models only', async () => {
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);
  await screen.findByText('Parakeet v3');
  expect(screen.getByLabelText('Parakeet v3 languages')).toBeTruthy();
  expect(screen.getByLabelText('Whisper base languages')).toBeTruthy();
  expect(screen.queryByLabelText('Parakeet v2 languages')).toBeNull();
});

it('defaults to Automatic and names the model it is using', async () => {
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);
  expect(await screen.findByText(/Using Parakeet v2/)).toBeTruthy();
  expect(isSelected('Automatic')).toBe(true);
});

it('picks a downloaded model for the workflow', async () => {
  render(<OnDeviceModelSection scope="upload" picked={undefined} />);
  fireEvent.press(await screen.findByText('Parakeet v3'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('upload', 'parakeet-v3');
});

// Private mode shows a workflow saved to Cloud or Bring Your Own Key as Automatic; tapping that
// row must not quietly replace the saved choice, which applies again when Private mode is off.
it('keeps a locked choice when Automatic is tapped, but still picks a model', async () => {
  render(<OnDeviceModelSection scope="upload" picked={undefined} lockedChoice />);
  fireEvent.press(await screen.findByText('Automatic'));
  expect(mockPickLocalModel).not.toHaveBeenCalled();
  expect(isSelected('Automatic')).toBe(true);
  fireEvent.press(screen.getByText('Parakeet v3'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('upload', 'parakeet-v3');
});

it('shows the picked model as selected and can go back to Automatic', async () => {
  render(<OnDeviceModelSection scope="dictation" picked="parakeet-v3" />);
  await screen.findByText('Parakeet v3');
  expect(isSelected('Parakeet v3')).toBe(true);
  expect(isSelected('Automatic')).toBe(false);
  fireEvent.press(screen.getByText('Automatic'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('dictation', undefined);
});

it('opens the speech models with the tapped model downloading', async () => {
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);
  fireEvent.press(await screen.findByText('Whisper base'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'speech', download: 'whisper-base' },
  });
  expect(mockPickLocalModel).not.toHaveBeenCalled();
});

it('does not let a model that misses a language be picked, and falls back to Automatic', async () => {
  mockLanguages = ['fr'];
  render(<OnDeviceModelSection scope="dictation" picked="parakeet-v2" />);
  expect(await screen.findByText(/Doesn't cover your languages/)).toBeTruthy();
  fireEvent.press(screen.getByText('Parakeet v2'));
  expect(mockPickLocalModel).not.toHaveBeenCalled();
  expect(isSelected('Automatic')).toBe(true);
});

it('says when the model Automatic falls back to misses the languages', async () => {
  mockLanguages = ['ja'];
  mockAvailability = { ...mockAvailability, parakeetV2Downloaded: false };
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);
  expect(
    await screen.findByText(/Using Parakeet v3\. It doesn't cover your languages\./),
  ).toBeTruthy();
});

it('lets Parakeet v3 be picked on auto-detect, but not English-only v2', async () => {
  mockLanguages = [];
  mockAvailability = { ...mockAvailability, whisperDownloaded: true };
  render(<OnDeviceModelSection scope="dictation" picked="parakeet-v3" />);
  await screen.findByText('Parakeet v3');
  expect(isSelected('Parakeet v3')).toBe(true);
  expect(screen.getAllByText(/Doesn't cover your languages/)).toHaveLength(1);
  fireEvent.press(screen.getByText('Parakeet v2'));
  expect(mockPickLocalModel).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('Parakeet v3'));
  expect(mockPickLocalModel).toHaveBeenCalledWith('dictation', 'parakeet-v3');
});

it('keeps Automatic on Whisper base for auto-detect', async () => {
  mockLanguages = [];
  mockAvailability = { ...mockAvailability, whisperDownloaded: true };
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);
  expect(await screen.findByText(/Using Whisper base\./)).toBeTruthy();
  expect(isSelected('Automatic')).toBe(true);
});

it.each([false, true])(
  'hides the Automatic status when v3 is picked (Whisper installed: %s)',
  async (whisperDownloaded) => {
    mockLanguages = [];
    mockAvailability = { ...mockAvailability, parakeetV2Downloaded: false, whisperDownloaded };
    render(<OnDeviceModelSection scope="dictation" picked="parakeet-v3" />);
    await screen.findByText('Auto-detect is limited to 25 European languages.');
    expect(isSelected('Parakeet v3')).toBe(true);
    expect(screen.queryByText(/Using |doesn't cover your languages/i)).toBeNull();
  },
);

it('explains the auto-detect limit when Automatic falls back to v3', async () => {
  mockLanguages = [];
  mockAvailability = { ...mockAvailability, parakeetV2Downloaded: false, whisperDownloaded: false };
  render(<OnDeviceModelSection scope="upload" picked={undefined} />);
  await screen.findByText(/Using Parakeet v3\. Auto-detect is limited to 25 European languages\./);
  expect(isSelected('Automatic')).toBe(true);
  expect(screen.queryByText(/doesn't cover your languages/i)).toBeNull();
});

it('shows live download progress, preparing, and error states on non-downloaded rows and navigates on press', async () => {
  mockAvailability = {
    parakeetSupported: true,
    parakeetV2Downloaded: false,
    parakeetV3Downloaded: false,
    whisperDownloaded: false,
  };
  mockDownloads = {
    ...IDLE_DOWNLOADS(),
    'openwhispr-ribbon-1': { status: 'downloading', progress: 0.42 },
    'parakeet-v2': { status: 'preparing', progress: 1 },
    'whisper-base': { status: 'error', progress: 0, error: 'Failed' },
  };
  render(<OnDeviceModelSection scope="dictation" picked={undefined} />);

  function rowFor(title: string) {
    let node = screen.getByText(title).parent;
    while (node && node.props.accessibilityRole !== 'button') node = node.parent;
    return node!;
  }

  await screen.findByText('OpenWhispr Ribbon 1');
  expect(within(rowFor('OpenWhispr Ribbon 1')).getByText('42%')).toBeTruthy();
  expect(within(rowFor('Parakeet v2')).getByText('Preparing…')).toBeTruthy();
  expect(within(rowFor('Whisper base')).getByText('Failed')).toBeTruthy();
  expect(within(rowFor('Parakeet v3')).getByText('Download')).toBeTruthy();

  fireEvent.press(screen.getByText('OpenWhispr Ribbon 1'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'speech', download: 'openwhispr-ribbon-1' },
  });

  fireEvent.press(screen.getByText('Whisper base'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'speech', download: 'whisper-base' },
  });
});
