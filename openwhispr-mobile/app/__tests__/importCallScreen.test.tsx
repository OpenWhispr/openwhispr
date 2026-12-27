import React from 'react';
import { Alert, AppState } from 'react-native';
import { render, waitFor } from '@testing-library/react-native';

const mockCanDismiss = jest.fn(() => false);
const mockDismiss = jest.fn();
const mockDismissAll = jest.fn();
const mockNavigate = jest.fn();
const mockReplace = jest.fn();
let mockParams: { id?: string } = {};

const mockConsumePendingSharedImportId = jest.fn();
const mockConsumePendingSharedImportIdIfMatches = jest.fn((_expected: string) => false);
const mockHasPendingSharedImportId = jest.fn(() => false);
const mockFsFiles = new Map<string, string>();
let mockContainerPath: string | null = null;
const mockImportAudioIntoMeetingNote = jest.fn();
const mockNotesInitialize = jest.fn();
const mockSetActiveNoteId = jest.fn();

let mockConfigStoreState: {
  config: Record<string, unknown> | null;
  hydrated: boolean;
  loadError: string | null;
  isLoading: boolean;
  error: string | null;
  loadConfig: jest.Mock<Promise<void>, []>;
} = {
  config: {},
  hydrated: true,
  loadError: null,
  isLoading: false,
  error: null,
  loadConfig: jest.fn(async () => undefined),
};

let mockNotesStoreState = {
  isInitialized: true,
  initialize: mockNotesInitialize,
  setActiveNoteId: mockSetActiveNoteId,
  importAudioIntoMeetingNote: (...args: unknown[]) => mockImportAudioIntoMeetingNote(...args),
};

jest.mock('react-native-css-interop', () => ({
  createInteropElement: jest.requireActual('react').createElement,
}));

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(async (uri: string) => {
    if (uri.endsWith('/')) {
      return { exists: [...mockFsFiles.keys()].some((k) => k.startsWith(uri)) };
    }
    return { exists: mockFsFiles.has(uri) };
  }),
  readDirectoryAsync: jest.fn(async (dirUri: string) =>
    [...mockFsFiles.keys()]
      .filter((k) => k.startsWith(dirUri))
      .map((k) => decodeURIComponent(k.slice(dirUri.length))),
  ),
  readAsStringAsync: jest.fn(async (uri: string) => {
    const val = mockFsFiles.get(uri);
    if (val === undefined) throw new Error(`ENOENT: ${uri}`);
    return val;
  }),
  writeAsStringAsync: jest.fn(async (uri: string, content: string) => {
    mockFsFiles.set(uri, content);
  }),
  deleteAsync: jest.fn(async (uri: string) => {
    mockFsFiles.delete(uri);
  }),
}));

jest.mock('expo-router', () => ({
  router: {
    canDismiss: () => mockCanDismiss(),
    dismiss: (...args: unknown[]) => mockDismiss(...args),
    dismissAll: (...args: unknown[]) => mockDismissAll(...args),
    navigate: (...args: unknown[]) => mockNavigate(...args),
    replace: (...args: unknown[]) => mockReplace(...args),
  },
  useLocalSearchParams: () => mockParams,
}));

jest.mock('@/components/ui/Text', () => {
  const { Text } = jest.requireActual('react-native');
  return { Text };
});

jest.mock('@/lib/sentry', () => ({
  Sentry: { captureException: jest.fn(), captureMessage: jest.fn() },
}));

jest.mock('@/lib/sharedCallImportLink', () => ({
  consumePendingSharedImportId: () => mockConsumePendingSharedImportId(),
  consumePendingSharedImportIdIfMatches: (expected: string) =>
    mockConsumePendingSharedImportIdIfMatches(expected),
  hasPendingSharedImportId: () => mockHasPendingSharedImportId(),
}));

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ isInitialized: true, user: { id: 'u1' }, isGuest: false }) },
}));

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => mockConfigStoreState,
    subscribe: () => () => undefined,
  },
}));

jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: { getState: () => ({ isActive: false, isCheckingInitialUrl: false }) },
}));

jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: { getState: () => ({ finished: true }) },
}));

jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: { getState: () => mockNotesStoreState },
}));

jest.mock('../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getAppGroupContainerPath: () => mockContainerPath },
}));

import { CallImportError } from '@/lib/callImportError';
import * as sharedCallImport from '@/lib/sharedCallImport';
import ImportCallScreen from '../import-call';

let alertSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  sharedCallImport.resetSharedCallImportCache();
  mockFsFiles.clear();
  mockContainerPath = null;
  mockParams = { id: 'call-1' };
  mockCanDismiss.mockReturnValue(false);
  mockConfigStoreState = {
    config: {},
    hydrated: true,
    loadError: null,
    isLoading: false,
    error: null,
    loadConfig: jest.fn(async () => undefined),
  };
  mockNotesStoreState = {
    isInitialized: true,
    initialize: mockNotesInitialize,
    setActiveNoteId: mockSetActiveNoteId,
    importAudioIntoMeetingNote: (...args: unknown[]) => mockImportAudioIntoMeetingNote(...args),
  };
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ImportCallScreen', () => {
  it('initializes notes if needed, replaces onto the imported note when no modal stack can dismiss, and consumes pending id', async () => {
    mockNotesStoreState.isInitialized = false;
    jest.spyOn(sharedCallImport, 'drainSharedCallImports').mockResolvedValue({
      importedNoteIds: [42],
      primaryNoteId: 42,
      noteIdsByImportId: { 'call-1': 42 },
      errorsByImportId: {},
      dropped: 0,
    });

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/42', { withAnchor: true });
    });

    expect(mockConsumePendingSharedImportId).toHaveBeenCalledTimes(1);
    expect(mockNotesInitialize).toHaveBeenCalledTimes(1);
    expect(mockSetActiveNoteId).toHaveBeenCalledWith(42);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('dismisses the back stack and navigates with anchor when router.canDismiss() is true', async () => {
    mockCanDismiss.mockReturnValue(true);
    jest.spyOn(sharedCallImport, 'drainSharedCallImports').mockResolvedValue({
      importedNoteIds: [42],
      primaryNoteId: 42,
      noteIdsByImportId: { 'call-1': 42 },
      errorsByImportId: {},
      dropped: 0,
    });

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(mockDismissAll).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('/(tabs)/(notes)/42', { withAnchor: true });
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('opens the primary note and shows a secondary error alert when another queued recording failed', async () => {
    jest.spyOn(sharedCallImport, 'drainSharedCallImports').mockResolvedValue({
      importedNoteIds: [42],
      primaryNoteId: 42,
      noteIdsByImportId: { 'call-1': 42 },
      errorsByImportId: { 'call-2': 'Unsupported audio format.' },
      dropped: 1,
    });

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/42', { withAnchor: true });
      expect(alertSpy).toHaveBeenCalledWith(
        'Some recordings could not be imported',
        'Unsupported audio format.',
      );
    });
  });

  it('alerts with the preferred failure message and dismisses when preferred import fails', async () => {
    mockCanDismiss.mockReturnValue(true);
    jest.spyOn(sharedCallImport, 'drainSharedCallImports').mockResolvedValue({
      importedNoteIds: [],
      primaryNoteId: null,
      noteIdsByImportId: {},
      errorsByImportId: { 'call-1': 'Download an on-device speech model.' },
      dropped: 0,
    });

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Couldn't import call recording",
        'Download an on-device speech model.',
      );
      expect(mockDismiss).toHaveBeenCalledTimes(1);
    });
  });

  it('shows a load-failed settings message when config hydration fails with loadError', async () => {
    jest.spyOn(sharedCallImport, 'waitForConfigHydrated').mockResolvedValue(false);
    const drainSpy = jest.spyOn(sharedCallImport, 'drainSharedCallImports');
    mockConfigStoreState = { ...mockConfigStoreState, hydrated: false, loadError: 'SQLite locked' };

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Couldn't import call recording",
        "Couldn't load your settings. Please try again.",
      );
      expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)', { withAnchor: true });
    });
    expect(drainSpy).not.toHaveBeenCalled();
  });

  it('shows a still-loading message when config hydration times out without loadError', async () => {
    jest.spyOn(sharedCallImport, 'waitForConfigHydrated').mockResolvedValue(false);
    mockConfigStoreState = { ...mockConfigStoreState, hydrated: false, loadError: null };

    render(<ImportCallScreen />);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Couldn't import call recording",
        'OpenWhispr is still loading your settings. Please try opening the recording again.',
      );
      expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)', { withAnchor: true });
    });
  });

  it('aborts waiting and performs no navigation or alerts after unmount', async () => {
    let resolveHydrated!: (value: boolean) => void;
    let capturedSignal: AbortSignal | undefined;
    jest
      .spyOn(sharedCallImport, 'waitForConfigHydrated')
      .mockImplementation((_timeout?: number, signal?: AbortSignal) => {
        capturedSignal = signal;
        return new Promise<boolean>((resolve) => {
          resolveHydrated = resolve;
        });
      });
    const drainSpy = jest.spyOn(sharedCallImport, 'drainSharedCallImports');

    const { unmount } = render(<ImportCallScreen />);
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);
    expect(mockConsumePendingSharedImportIdIfMatches).toHaveBeenCalledWith('call-1');

    resolveHydrated(true);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(drainSpy).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('suppresses duplicate alerts when startSharedCallImportOutbox shares the same failing drain', async () => {
    mockContainerPath = '/var/mobile/AppGroup';
    const dir = 'file:///var/mobile/AppGroup/shared-imports/';
    mockFsFiles.set(
      `${dir}call-1.json`,
      JSON.stringify({
        version: 1,
        importId: 'call-1',
        fileName: 'Call.m4a',
        audioFile: 'call-1.m4a',
        fileExtension: 'm4a',
        createdAtMs: Date.now() - 1_000,
        ownerAccountId: 'u1',
      }),
    );
    mockFsFiles.set(`${dir}call-1.m4a`, 'audio-bytes');
    mockImportAudioIntoMeetingNote.mockRejectedValue(
      new CallImportError('LOCAL_MODEL_REQUIRED', 'Download an on-device speech model.'),
    );

    jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    const origCurrentStateDesc = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });

    let stopOutbox: (() => void) | undefined;
    try {
      const { unmount } = render(<ImportCallScreen />);
      stopOutbox = sharedCallImport.startSharedCallImportOutbox();

      await waitFor(() => {
        expect(alertSpy).toHaveBeenCalledWith(
          "Couldn't import call recording",
          'Download an on-device speech model.',
        );
        expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)', { withAnchor: true });
      });

      unmount();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(alertSpy).toHaveBeenCalledTimes(1);
    } finally {
      stopOutbox?.();
      if (origCurrentStateDesc) {
        Object.defineProperty(AppState, 'currentState', origCurrentStateDesc);
      } else {
        delete (AppState as unknown as Record<string, unknown>).currentState;
      }
    }
  });

  it('does not stack a duplicate alert on warm launch when the outbox already alerted before ImportCallScreen mounted', async () => {
    mockContainerPath = '/var/mobile/AppGroup';
    const dir = 'file:///var/mobile/AppGroup/shared-imports/';
    mockFsFiles.set(
      `${dir}call-1.json`,
      JSON.stringify({
        version: 1,
        importId: 'call-1',
        fileName: 'Call.m4a',
        audioFile: 'call-1.m4a',
        fileExtension: 'm4a',
        createdAtMs: Date.now() - 1_000,
        ownerAccountId: 'u1',
      }),
    );
    mockFsFiles.set(`${dir}call-1.m4a`, 'audio-bytes');
    mockImportAudioIntoMeetingNote.mockRejectedValue(
      new CallImportError('LOCAL_MODEL_REQUIRED', 'Download an on-device speech model.'),
    );

    jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    const origCurrentStateDesc = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });

    const stopOutbox = sharedCallImport.startSharedCallImportOutbox();
    try {
      // Outbox drains and alerts first while ImportCallScreen is not mounted yet.
      await waitFor(() => {
        expect(alertSpy).toHaveBeenCalledTimes(1);
      });

      // Linking delivers the warm-launch URL and mounts ImportCallScreen afterward.
      render(<ImportCallScreen />);

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)', { withAnchor: true });
      });
      expect(alertSpy).toHaveBeenCalledTimes(1);
    } finally {
      stopOutbox();
      if (origCurrentStateDesc) {
        Object.defineProperty(AppState, 'currentState', origCurrentStateDesc);
      } else {
        delete (AppState as unknown as Record<string, unknown>).currentState;
      }
    }
  });
});
