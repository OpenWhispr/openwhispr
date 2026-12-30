const mockFsFiles = new Map<string, string>();
let mockContainerPath: string | null = null;
let mockAuthState: {
  isInitialized: boolean;
  user: { id: string } | null;
  isGuest: boolean;
} = { isInitialized: true, user: null, isGuest: false };
const mockAuthListeners = new Set<() => void>();

type MockConfigState = {
  config: Record<string, unknown> | null;
  hydrated: boolean;
  loadError: string | null;
  isLoading: boolean;
  error: string | null;
  loadConfig: jest.Mock<Promise<void>, []>;
};
const mockLoadConfig = jest.fn<Promise<void>, []>(async () => undefined);
let mockConfigState: MockConfigState = {
  config: {},
  hydrated: true,
  loadError: null,
  isLoading: false,
  error: null,
  loadConfig: mockLoadConfig,
};
const mockConfigListeners = new Set<(state: MockConfigState) => void>();
const setMockConfigState = (patch: Partial<MockConfigState>): void => {
  mockConfigState = { ...mockConfigState, ...patch };
  for (const listener of mockConfigListeners) listener(mockConfigState);
};

type MockHandoffState = { isActive: boolean; isCheckingInitialUrl: boolean };
let mockHandoffState: MockHandoffState = { isActive: false, isCheckingInitialUrl: false };
const mockHandoffListeners = new Set<(state: MockHandoffState) => void>();
const setMockHandoffState = (patch: Partial<MockHandoffState>): void => {
  mockHandoffState = { ...mockHandoffState, ...patch };
  for (const listener of mockHandoffListeners) listener(mockHandoffState);
};
const mockSyncState = new Map<string, string>();
const mockImportAudioIntoMeetingNote = jest.fn();

const mockAppStateListeners = new Set<(state: string) => void>();
const mockAlert = jest.fn();
let mockAppStateCurrent = 'active';

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Alert: { alert: (...args: unknown[]) => mockAlert(...args) },
  AppState: {
    get currentState() {
      return mockAppStateCurrent;
    },
    addEventListener: jest.fn((_event: string, listener: (state: string) => void) => {
      mockAppStateListeners.add(listener);
      return {
        remove: () => {
          mockAppStateListeners.delete(listener);
        },
      };
    }),
  },
}));

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(async (uri: string) => {
    if (uri.endsWith('/')) {
      const hasAny = [...mockFsFiles.keys()].some((key) => key.startsWith(uri));
      return { exists: hasAny };
    }
    return { exists: mockFsFiles.has(uri) };
  }),
  readDirectoryAsync: jest.fn(async (dirUri: string) =>
    [...mockFsFiles.keys()]
      .filter((key) => key.startsWith(dirUri))
      .map((key) => decodeURIComponent(key.slice(dirUri.length))),
  ),
  readAsStringAsync: jest.fn(async (uri: string) => {
    const value = mockFsFiles.get(uri);
    if (value === undefined) throw new Error(`ENOENT: ${uri}`);
    return value;
  }),
  writeAsStringAsync: jest.fn(async (uri: string, content: string) => {
    mockFsFiles.set(uri, content);
  }),
  deleteAsync: jest.fn(async (uri: string) => {
    mockFsFiles.delete(uri);
  }),
}));

jest.mock('@/lib/sentry', () => ({
  Sentry: {
    captureException: jest.fn(),
    captureMessage: jest.fn(),
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => mockAuthState,
    subscribe: (listener: () => void) => {
      mockAuthListeners.add(listener);
      return () => {
        mockAuthListeners.delete(listener);
      };
    },
  },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => mockConfigState,
    subscribe: (listener: (state: MockConfigState) => void) => {
      mockConfigListeners.add(listener);
      return () => {
        mockConfigListeners.delete(listener);
      };
    },
  },
}));
jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: {
    getState: () => mockHandoffState,
    subscribe: (listener: (state: MockHandoffState) => void) => {
      mockHandoffListeners.add(listener);
      return () => {
        mockHandoffListeners.delete(listener);
      };
    },
  },
}));
jest.mock('@/data', () => ({
  notesRepository: {
    getSyncState: (key: string) => mockSyncState.get(key) ?? null,
    setSyncState: (key: string, value: string) => {
      mockSyncState.set(key, value);
    },
    clearSyncState: (key: string) => {
      mockSyncState.delete(key);
    },
  },
}));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: {
    getState: () => ({
      importAudioIntoMeetingNote: (...args: unknown[]) => mockImportAudioIntoMeetingNote(...args),
    }),
  },
}));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: { getState: () => ({ finished: true }) },
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getAppGroupContainerPath: () => mockContainerPath },
}));

import { CallImportError, isExpectedCallImportRefusal } from '@/lib/callImportError';
import { deriveImportedCallTitle } from '@/lib/importedCallTitle';
import { Sentry } from '@/lib/sentry';
import { recordAnonymousUser } from '@/sync/syncIdentity';
import {
  acquireImportCallScreenOwnership,
  claimUnhandledOutboxError,
  clearSharedCallImports,
  drainSharedCallImports,
  isConfigHydrated,
  markOutboxErrorsHandled,
  parseSharedCallImportManifest,
  resetSharedCallImportCache,
  startSharedCallImportOutbox,
  syncSharedCallImportOwner,
  toFriendlyCallImportError,
  waitForConfigHydrated,
  type SharedImportFiles,
} from '@/lib/sharedCallImport';
import {
  capturePendingSharedImportId,
  consumePendingSharedImportId,
  consumePendingSharedImportIdIfMatches,
  hasPendingSharedImportId,
  isSharedImportUrl,
} from '@/lib/sharedCallImportLink';

function createMemoryFiles(
  entries: Record<string, string>,
  mtimes: Record<string, number> = {},
): {
  files: SharedImportFiles;
  store: Map<string, string>;
  remaining: () => string[];
} {
  const store = new Map<string, string>(Object.entries(entries));
  return {
    store,
    files: {
      uri: (name) => `file:///app-group/shared-imports/${name}`,
      list: async () => [...store.keys()],
      read: async (name) => store.get(name) ?? null,
      exists: async (name) => store.has(name),
      mtimeMs: async (name) => (store.has(name) ? (mtimes[name] ?? null) : null),
      remove: async (name) => {
        store.delete(name);
      },
    },
    remaining: () => [...store.keys()].sort(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockImportAudioIntoMeetingNote.mockReset();
  mockFsFiles.clear();
  mockContainerPath = null;
  mockAuthState = { isInitialized: true, user: null, isGuest: false };
  mockAuthListeners.clear();
  mockConfigState = {
    config: {},
    hydrated: true,
    loadError: null,
    isLoading: false,
    error: null,
    loadConfig: mockLoadConfig,
  };
  mockConfigListeners.clear();
  mockHandoffState = { isActive: false, isCheckingInitialUrl: false };
  mockHandoffListeners.clear();
  mockSyncState.clear();
  mockAppStateListeners.clear();
  mockAppStateCurrent = 'active';
  resetSharedCallImportCache();
  consumePendingSharedImportId();
});

describe('sharedCallImportLink', () => {
  it('recognizes import-call URLs across dev/prod schemes and relative paths while rejecting universal links', () => {
    expect(isSharedImportUrl('openwhispr://import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('openwhispr-dev://import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('/import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('/import-call#section')).toBe(true);
    expect(isSharedImportUrl('openwhispr://keyboard-settings')).toBe(false);
    expect(isSharedImportUrl('openwhispr://other-host/import-call')).toBe(false);
    expect(isSharedImportUrl('https://try.openwhispr.com/creator')).toBe(false);
    expect(isSharedImportUrl('https://try.openwhispr.com/import-call')).toBe(false);
    expect(isSharedImportUrl('http://openwhispr.com/import-call')).toBe(false);
  });

  it('captures and consumes pending shared import ids across auth/onboarding gates', () => {
    capturePendingSharedImportId('openwhispr://import-call?id=call-42');
    expect(consumePendingSharedImportId()).toBe('call-42');
    expect(consumePendingSharedImportId()).toBeNull();
  });

  it('clears pending shared import id only when consumePendingSharedImportIdIfMatches matches', () => {
    capturePendingSharedImportId('openwhispr://import-call?id=call-42');
    expect(consumePendingSharedImportIdIfMatches('call-99')).toBe(false);
    expect(hasPendingSharedImportId()).toBe(true);
    expect(consumePendingSharedImportIdIfMatches('call-42')).toBe(true);
    expect(hasPendingSharedImportId()).toBe(false);
    expect(consumePendingSharedImportIdIfMatches('call-42')).toBe(false);
  });
});

describe('parseSharedCallImportManifest', () => {
  it('parses a valid manifest and trims fields', () => {
    const parsed = parseSharedCallImportManifest(
      JSON.stringify({
        version: 1,
        importId: ' abc-123 ',
        fileName: ' Call with Alex.m4a ',
        audioFile: ' abc-123.m4a ',
        fileExtension: 'M4A',
        createdAtMs: 1_700_000_000_000,
        suggestedTitle: ' Call with Alex ',
      }),
    );

    expect(parsed).toEqual({
      version: 1,
      importId: 'abc-123',
      fileName: 'Call with Alex.m4a',
      audioFile: 'abc-123.m4a',
      fileExtension: 'm4a',
      createdAtMs: 1_700_000_000_000,
      suggestedTitle: 'Call with Alex',
    });
  });

  it('normalizes whitespace-only suggestedTitle to null and trims optional ownerAccountId', () => {
    const parsed = parseSharedCallImportManifest(
      JSON.stringify({
        version: 1,
        importId: 'abc-123',
        fileName: 'Call.m4a',
        audioFile: 'abc-123.m4a',
        fileExtension: 'm4a',
        createdAtMs: 1_700_000_000_000,
        suggestedTitle: '   ',
        ownerAccountId: ' user-42 ',
      }),
    );

    expect(parsed).toEqual({
      version: 1,
      importId: 'abc-123',
      fileName: 'Call.m4a',
      audioFile: 'abc-123.m4a',
      fileExtension: 'm4a',
      createdAtMs: 1_700_000_000_000,
      suggestedTitle: null,
      ownerAccountId: 'user-42',
    });
  });

  it('rejects path traversal, .json audioFile, special URI chars, and malformed payloads', () => {
    expect(parseSharedCallImportManifest('not-json')).toBeNull();
    for (const audioFile of ['../escape.m4a', 'other.json', '.', 'a?b=1.m4a', 'a#b.m4a']) {
      expect(
        parseSharedCallImportManifest(
          JSON.stringify({
            version: 1,
            importId: 'abc',
            fileName: 'call.m4a',
            audioFile,
            fileExtension: 'm4a',
            createdAtMs: 1000,
          }),
        ),
      ).toBeNull();
    }
  });
});

describe('deriveImportedCallTitle', () => {
  it('prefers meaningful suggested titles or filenames and preserves non-extension dots', () => {
    expect(deriveImportedCallTitle('Call Recording.m4a', 'Call with Sarah')).toBe(
      'Call with Sarah',
    );
    expect(deriveImportedCallTitle('Investor Sync.m4a', null)).toBe('Investor Sync');
    expect(deriveImportedCallTitle('Call with Dr. Smith.m4a', null)).toBe('Call with Dr. Smith');
    expect(deriveImportedCallTitle('Call with Dr. Smith', null)).toBe('Call with Dr. Smith');
    expect(deriveImportedCallTitle("WhatsApp Audio - Mom's Birthday.opus", null)).toBe(
      "WhatsApp Audio - Mom's Birthday",
    );
    expect(deriveImportedCallTitle('WhatsApp Voice Note - Contract Negotiation.opus', null)).toBe(
      'WhatsApp Voice Note - Contract Negotiation',
    );
  });

  it('caps very long filenames to 120 characters', () => {
    const longName = `${'A'.repeat(160)}.m4a`;
    expect(deriveImportedCallTitle(longName, null)?.length).toBe(120);
  });

  it.each([
    ['Call Recording.m4a', null],
    ['Call Recording.m4a', 'Call Recording.m4a'],
    ['Call Recording (2).m4a', null],
    ['New Recording (3).m4a', null],
    ['Call_Recording_2.m4a', null],
    ['Call Recording 2.m4a', 'Audio Recording'],
    ['New Recording 14.m4a', null],
    ['PTT-20261210-WA0001.opus', null],
    ['PTT-20261210-WA0001 (1).opus', null],
    ['AUDIO-2026-12-14-14-30-00.opus', null],
    ['AUDIO-2026-12-14-14-30-00 (2).opus', null],
    ['WhatsApp Audio 2026-12-14 at 14.30.00.opus', null],
    ['WhatsApp Ptt 2026-12-14 at 14.30.00.ogg', null],
    ['Voice Note 1.opus', null],
    ['2026-12-10 09-30-00.m4a', null],
    ['20261210 093000.m4a', null],
    ['550e8400-e29b-41d4-a716-446655440000.m4a', null],
  ])('returns undefined for generic recording name (%s, %s) so AI titling runs', (file, title) => {
    expect(deriveImportedCallTitle(file, title)).toBeUndefined();
  });
});

describe('toFriendlyCallImportError', () => {
  it('masks raw AVFoundation transcode errors and maps disk-full errors cleanly', () => {
    const err = Object.assign(new Error('AVAudioFile OSStatus -10875 /private/var/foo.m4a'), {
      code: 'AUDIO_TRANSCODE_ERROR',
    });
    expect(toFriendlyCallImportError(err)).toMatch(/M4A, WAV, MP3, or OPUS/i);

    const diskErr = Object.assign(new Error('No space left on device'), {
      code: 'AUDIO_DISK_FULL_ERROR',
    });
    expect(toFriendlyCallImportError(diskErr)).toMatch(/storage space/i);

    const cocoaSpaceErr = new Error('The file couldn’t be saved because there isn’t enough space.');
    expect(toFriendlyCallImportError(cocoaSpaceErr)).toMatch(/storage space/i);

    const sqliteFullErr = new Error('SQLITE_FULL: database or disk is full');
    expect(toFriendlyCallImportError(sqliteFullErr)).toMatch(/storage space/i);

    // Filenames containing "out of space" must not turn a transcode error into a disk-full error.
    const filenameTranscodeErr = Object.assign(
      new Error('Failed to read /tmp/Running out of space.m4a'),
      { code: 'AUDIO_TRANSCODE_ERROR' },
    );
    expect(toFriendlyCallImportError(filenameTranscodeErr)).toMatch(/M4A, WAV, MP3, or OPUS/i);

    const vorbisErr = Object.assign(new Error('Only Opus audio inside Ogg containers'), {
      code: 'AUDIO_UNSUPPORTED_OGG_CODEC',
    });
    expect(toFriendlyCallImportError(vorbisErr)).toMatch(/Only Opus audio inside Ogg/i);
    expect(isExpectedCallImportRefusal(vorbisErr)).toBe(true);
  });
});

describe('drainSharedCallImports', () => {
  it('drains staged manifests in chronological order and resolves preferredImportId even after an earlier outbox drain', async () => {
    const now = 2_000_000;
    const { files, remaining } = createMemoryFiles({
      'older.json': JSON.stringify({
        version: 1,
        importId: 'older',
        fileName: 'Call 1.m4a',
        audioFile: 'older.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 5_000,
        suggestedTitle: 'Design Review',
      }),
      'older.m4a': 'audio-bytes-1',
      'newer.json': JSON.stringify({
        version: 1,
        importId: 'newer',
        fileName: 'Call Recording.m4a',
        audioFile: 'newer.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 1_000,
        suggestedTitle: null,
      }),
      'newer.m4a': 'audio-bytes-2',
    });

    let nextId = 100;
    const importCallAudio = jest.fn(async () => ({ id: nextId++ }));

    const outboxResult = await drainSharedCallImports({
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });
    expect(outboxResult.importedNoteIds).toEqual([100, 101]);
    expect(outboxResult.noteIdsByImportId).toEqual({ older: 100, newer: 101 });
    expect(remaining()).toEqual([]);

    const screenResult = await drainSharedCallImports({
      preferredImportId: 'newer',
      deps: {
        files,
        now: () => now + 100,
        canImport: () => true,
        importCallAudio,
      },
    });
    expect(screenResult.primaryNoteId).toBe(101);
  });

  it('re-drains when File B arrives while File A is in flight and opens File B instead of File A', async () => {
    const now = 3_000_000;
    const { files, store } = createMemoryFiles({
      'file-a.json': JSON.stringify({
        version: 1,
        importId: 'file-a',
        fileName: 'Call A.m4a',
        audioFile: 'file-a.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 2_000,
      }),
      'file-a.m4a': 'bytes-a',
    });

    let resolveFileA!: (value: { id: number }) => void;
    let notifyFileAStarted!: () => void;
    const fileAStarted = new Promise<void>((resolve) => {
      notifyFileAStarted = resolve;
    });
    const importCallAudio = jest.fn((input: { fileName: string }) => {
      if (input.fileName === 'Call A.m4a') {
        notifyFileAStarted();
        return new Promise<{ id: number }>((resolve) => {
          resolveFileA = resolve;
        });
      }
      return Promise.resolve({ id: 202 });
    });

    const deps = { files, now: () => now, canImport: () => true, importCallAudio };
    const drainA = drainSharedCallImports({ preferredImportId: 'file-a', deps });

    // Wait until File A has actually started transcoding before File B lands.
    await fileAStarted;
    store.set(
      'file-b.json',
      JSON.stringify({
        version: 1,
        importId: 'file-b',
        fileName: 'Call B.m4a',
        audioFile: 'file-b.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 500,
      }),
    );
    store.set('file-b.m4a', 'bytes-b');

    const drainB = drainSharedCallImports({ preferredImportId: 'file-b', deps });
    resolveFileA({ id: 201 });

    const [resA, resB] = await Promise.all([drainA, drainB]);
    expect(resA.primaryNoteId).toBe(201);
    expect(resB.primaryNoteId).toBe(202);
    expect(importCallAudio).toHaveBeenCalledTimes(2);
  });

  it('does not silently open another note when the explicit preferredImportId fails', async () => {
    const now = 4_000_000;
    const { files } = createMemoryFiles({
      'good.json': JSON.stringify({
        version: 1,
        importId: 'good',
        fileName: 'Good.m4a',
        audioFile: 'good.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 2_000,
      }),
      'good.m4a': 'bytes',
      'bad.json': JSON.stringify({
        version: 1,
        importId: 'bad',
        fileName: 'Bad.webm',
        audioFile: 'bad.webm',
        fileExtension: 'webm',
        createdAtMs: now - 1_000,
      }),
      'bad.webm': 'bytes',
    });

    const importCallAudio = jest.fn(async (input: { fileName: string }) => {
      if (input.fileName === 'Good.m4a') return { id: 300 };
      throw new CallImportError('UNSUPPORTED_FORMAT', "This audio format can't be imported.");
    });

    const result = await drainSharedCallImports({
      preferredImportId: 'bad',
      deps: { files, now: () => now, canImport: () => true, importCallAudio },
    });

    expect(result.primaryNoteId).toBeNull();
    expect(result.importedNoteIds).toEqual([300]);
    expect(result.errorsByImportId.bad).toMatch(/format can't be imported/i);
  });

  it('keeps staged files untouched when the user is not ready to import yet', async () => {
    const { files, remaining } = createMemoryFiles({
      'pending.json': JSON.stringify({
        version: 1,
        importId: 'pending',
        fileName: 'Call.m4a',
        audioFile: 'pending.m4a',
        fileExtension: 'm4a',
        createdAtMs: 1_000,
      }),
      'pending.m4a': 'bytes',
    });
    const importCallAudio = jest.fn();

    const result = await drainSharedCallImports({
      deps: {
        files,
        now: () => 2_000,
        canImport: () => false,
        importCallAudio,
      },
    });

    expect(result.primaryNoteId).toBeNull();
    expect(importCallAudio).not.toHaveBeenCalled();
    expect(remaining()).toEqual(['pending.json', 'pending.m4a']);
  });

  it('sweeps corrupt, mismatched-name, missing-audio, stale (>24h) manifests, aged orphaned audio, and stale (>24h) *.tmp files while keeping fresh copies and <24h *.tmp files', async () => {
    const now = 48 * 60 * 60 * 1000;
    const { files, remaining } = createMemoryFiles(
      {
        'corrupt.json': '{bad json',
        'wrong-name.json': JSON.stringify({
          version: 1,
          importId: 'different-id',
          fileName: 'Mismatch.m4a',
          audioFile: 'different-id.m4a',
          fileExtension: 'm4a',
          createdAtMs: now - 1_000,
        }),
        'missing.json': JSON.stringify({
          version: 1,
          importId: 'missing',
          fileName: 'Missing.m4a',
          audioFile: 'missing.m4a',
          fileExtension: 'm4a',
          createdAtMs: now - 1_000,
        }),
        'stale.json': JSON.stringify({
          version: 1,
          importId: 'stale',
          fileName: 'Stale.m4a',
          audioFile: 'stale.m4a',
          fileExtension: 'm4a',
          createdAtMs: now - 25 * 60 * 60 * 1000,
        }),
        'stale.m4a': 'old-bytes',
        'orphan-old.m4a': 'abandoned',
        'orphan-fresh.m4a': 'still-copying',
        'abandoned.m4a.tmp': 'killed-copy-bytes',
        'in-progress.m4a.tmp': 'staging-bytes',
      },
      {
        'orphan-old.m4a': now - 20 * 60 * 1000,
        'orphan-fresh.m4a': now - 30 * 1000,
        'abandoned.m4a.tmp': now - 25 * 60 * 60 * 1000,
        'in-progress.m4a.tmp': now - 20 * 60 * 1000,
      },
    );
    const importCallAudio = jest.fn();

    const result = await drainSharedCallImports({
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(result.dropped).toBe(6);
    expect(importCallAudio).not.toHaveBeenCalled();
    expect(remaining()).toEqual(['in-progress.m4a.tmp', 'orphan-fresh.m4a']);
  });

  it('skips the orphan audio sweep when any manifest hits a transient read error so its aged audio is preserved', async () => {
    const now = 48 * 60 * 60 * 1000;
    const { files, remaining } = createMemoryFiles(
      {
        'transient-io.json': 'placeholder',
        'transient-io.m4a': 'important-audio',
      },
      {
        'transient-io.m4a': now - 20 * 60 * 1000,
      },
    );
    const origRead = files.read.bind(files);
    files.read = async (name: string) => {
      if (name === 'transient-io.json') throw new Error('EAGAIN');
      return origRead(name);
    };
    const importCallAudio = jest.fn();

    const result = await drainSharedCallImports({
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(result.dropped).toBe(0);
    expect(importCallAudio).not.toHaveBeenCalled();
    expect(remaining()).toEqual(['transient-io.json', 'transient-io.m4a']);
  });

  it('drops manifests owned by a different account while importing matching or unstamped manifests', async () => {
    const now = 6_000_000;
    const { files, remaining } = createMemoryFiles({
      'other-user.json': JSON.stringify({
        version: 1,
        importId: 'other-user',
        fileName: 'Private.m4a',
        audioFile: 'other-user.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 3_000,
        ownerAccountId: 'user-b',
      }),
      'other-user.m4a': 'secret-bytes',
      'same-user.json': JSON.stringify({
        version: 1,
        importId: 'same-user',
        fileName: 'Mine.m4a',
        audioFile: 'same-user.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 2_000,
        ownerAccountId: 'user-a',
      }),
      'same-user.m4a': 'my-bytes',
      'legacy.json': JSON.stringify({
        version: 1,
        importId: 'legacy',
        fileName: 'Legacy.m4a',
        audioFile: 'legacy.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 1_000,
      }),
      'legacy.m4a': 'legacy-bytes',
    });

    let nextId = 500;
    const importCallAudio = jest.fn(async (_input: { fileName?: string | null }) => ({
      id: nextId++,
    }));

    const result = await drainSharedCallImports({
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        currentAccountId: () => 'user-a',
        importCallAudio,
      },
    });

    expect(result.dropped).toBe(1);
    expect(result.importedNoteIds).toEqual([500, 501]);
    expect(importCallAudio).toHaveBeenCalledTimes(2);
    expect(importCallAudio.mock.calls.map(([arg]) => arg.fileName)).toEqual([
      'Mine.m4a',
      'Legacy.m4a',
    ]);
    expect(remaining()).toEqual([]);
  });

  it('imports anonymous-stamped manifests after an anonymous-to-real account link while dropping unrelated accounts', async () => {
    const now = 6_500_000;
    const makeFixtures = () =>
      createMemoryFiles({
        'anon-call.json': JSON.stringify({
          version: 1,
          importId: 'anon-call',
          fileName: 'Onboarding Call.m4a',
          audioFile: 'anon-call.m4a',
          fileExtension: 'm4a',
          createdAtMs: now - 2_000,
          ownerAccountId: 'anon-1',
        }),
        'anon-call.m4a': 'anon-bytes',
        'stranger-call.json': JSON.stringify({
          version: 1,
          importId: 'stranger-call',
          fileName: 'Stranger.m4a',
          audioFile: 'stranger-call.m4a',
          fileExtension: 'm4a',
          createdAtMs: now - 1_000,
          ownerAccountId: 'user-b',
        }),
        'stranger-call.m4a': 'stranger-bytes',
      });

    // 1. Custom isSameOwner dependency
    const customFixtures = makeFixtures();
    const customImport = jest.fn(async (_input: { fileName?: string | null }) => ({ id: 601 }));
    const customResult = await drainSharedCallImports({
      deps: {
        files: customFixtures.files,
        now: () => now,
        canImport: () => true,
        currentAccountId: () => 'real-1',
        isSameOwner: (owner, current) => owner === 'anon-1' && current === 'real-1',
        importCallAudio: customImport,
      },
    });
    expect(customResult.importedNoteIds).toEqual([601]);
    expect(customResult.dropped).toBe(1);
    expect(customImport.mock.calls.map(([arg]) => arg.fileName)).toEqual(['Onboarding Call.m4a']);
    expect(customFixtures.remaining()).toEqual([]);

    // 2. Default isAccountLink integration via syncIdentity
    recordAnonymousUser('anon-1');
    const realLinkFixtures = makeFixtures();
    const realLinkImport = jest.fn(async (_input: { fileName?: string | null }) => ({ id: 602 }));
    const realLinkResult = await drainSharedCallImports({
      deps: {
        files: realLinkFixtures.files,
        now: () => now,
        canImport: () => true,
        currentAccountId: () => 'real-1',
        importCallAudio: realLinkImport,
      },
    });
    expect(realLinkResult.importedNoteIds).toEqual([602]);
    expect(realLinkResult.dropped).toBe(1);
    expect(realLinkImport.mock.calls.map(([arg]) => arg.fileName)).toEqual(['Onboarding Call.m4a']);
    expect(realLinkFixtures.remaining()).toEqual([]);
  });

  it('preserves staged files on recoverable/transient errors (missing model, disk full) and drops permanent format/empty errors without noisy Sentry alerts', async () => {
    const now = 5_000_000;
    const { files, remaining } = createMemoryFiles({
      'needs-model.json': JSON.stringify({
        version: 1,
        importId: 'needs-model',
        fileName: 'Call Model.m4a',
        audioFile: 'needs-model.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 4_000,
      }),
      'needs-model.m4a': 'bytes-1',
      'disk-full.json': JSON.stringify({
        version: 1,
        importId: 'disk-full',
        fileName: 'Call Disk.m4a',
        audioFile: 'disk-full.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 3_000,
      }),
      'disk-full.m4a': 'bytes-2',
      'empty-audio.json': JSON.stringify({
        version: 1,
        importId: 'empty-audio',
        fileName: 'Empty.m4a',
        audioFile: 'empty-audio.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 2_000,
      }),
      'empty-audio.m4a': 'bytes-3',
      'corrupt-audio.json': JSON.stringify({
        version: 1,
        importId: 'corrupt-audio',
        fileName: 'Bad.m4a',
        audioFile: 'corrupt-audio.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 1_000,
      }),
      'corrupt-audio.m4a': 'bytes-4',
    });

    const importCallAudio = jest.fn(async (input: { fileName: string }) => {
      if (input.fileName === 'Call Model.m4a') {
        throw new CallImportError('LOCAL_MODEL_REQUIRED', 'Download an on-device speech model.');
      }
      if (input.fileName === 'Call Disk.m4a') {
        throw Object.assign(new Error('No space left'), { code: 'AUDIO_DISK_FULL_ERROR' });
      }
      if (input.fileName === 'Empty.m4a') {
        throw new CallImportError(
          'EMPTY_AUDIO',
          "This audio file doesn't contain any playable audio.",
        );
      }
      throw Object.assign(new Error('raw avfoundation error'), { code: 'AUDIO_TRANSCODE_ERROR' });
    });

    const result = await drainSharedCallImports({
      preferredImportId: 'corrupt-audio',
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(result.dropped).toBe(2);
    expect(result.errorsByImportId['needs-model']).toMatch(/on-device speech model/i);
    expect(result.errorsByImportId['disk-full']).toMatch(/storage space/i);
    expect(result.errorsByImportId['empty-audio']).toMatch(/playable audio/i);
    expect(result.errorsByImportId['corrupt-audio']).toMatch(/M4A, WAV, MP3, or OPUS/i);
    // Recoverable/transient failures stay queued; permanent failures are swept.
    expect(remaining()).toEqual([
      'disk-full.json',
      'disk-full.m4a',
      'needs-model.json',
      'needs-model.m4a',
    ]);
    // Expected user refusals (LOCAL_MODEL_REQUIRED, EMPTY_AUDIO) are not sent to Sentry;
    // unexpected native failures (AUDIO_DISK_FULL_ERROR, AUDIO_TRANSCODE_ERROR) are.
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('drops unrecognized/unexpected errors after surfacing once while retaining transient SQLite locks and SQLITE_FULL', async () => {
    const now = 5_000_000;
    const { files, remaining } = createMemoryFiles({
      'unexpected.json': JSON.stringify({
        version: 1,
        importId: 'unexpected',
        fileName: 'PTT-20261215-WA0001.opus',
        audioFile: 'unexpected.opus',
        fileExtension: 'opus',
        createdAtMs: now - 3_000,
      }),
      'unexpected.opus': 'bytes-1',
      'sqlite-busy.json': JSON.stringify({
        version: 1,
        importId: 'sqlite-busy',
        fileName: 'PTT-20261215-WA0002.opus',
        audioFile: 'sqlite-busy.opus',
        fileExtension: 'opus',
        createdAtMs: now - 2_000,
      }),
      'sqlite-busy.opus': 'bytes-2',
      'sqlite-full.json': JSON.stringify({
        version: 1,
        importId: 'sqlite-full',
        fileName: 'PTT-20261215-WA0003.opus',
        audioFile: 'sqlite-full.opus',
        fileExtension: 'opus',
        createdAtMs: now - 1_000,
      }),
      'sqlite-full.opus': 'bytes-3',
    });

    const result = await drainSharedCallImports({
      preferredImportId: 'unexpected',
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio: jest.fn(async (input: { fileName: string }) => {
          if (input.fileName === 'PTT-20261215-WA0002.opus') {
            throw new Error('SQLITE_BUSY: database is locked');
          }
          if (input.fileName === 'PTT-20261215-WA0003.opus') {
            throw new Error('SQLITE_FULL: database or disk is full');
          }
          throw new Error("File '/tmp/audiotools_1.wav/..' is not writable");
        }),
      },
    });

    expect(result.dropped).toBe(1);
    expect(result.errorsByImportId.unexpected).toMatch(/Please try again/i);
    expect(result.errorsByImportId['sqlite-full']).toMatch(/storage space/i);
    expect(remaining()).toEqual([
      'sqlite-busy.json',
      'sqlite-busy.opus',
      'sqlite-full.json',
      'sqlite-full.opus',
    ]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);
  });

  it('silently drops the Share Sheet pin setup placeholder clip without importing or erroring', async () => {
    const now = 1_700_000_050_000;
    const { files, remaining } = createMemoryFiles({
      'pin-setup.json': JSON.stringify({
        version: 1,
        importId: 'pin-setup',
        fileName: 'OpenWhispr-Share-Setup.wav',
        audioFile: 'pin-setup.wav',
        fileExtension: 'wav',
        createdAtMs: now - 1000,
      }),
      'pin-setup.wav': 'RIFF...',
    });
    const importCallAudio = jest.fn();

    const result = await drainSharedCallImports({
      preferredImportId: 'pin-setup',
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(importCallAudio).not.toHaveBeenCalled();
    expect(result.primaryNoteId).toBeNull();
    expect(result.importedNoteIds).toEqual([]);
    expect(result.errorsByImportId).toEqual({});
    expect(result.dropped).toBe(1);
    expect(remaining()).toEqual([]);
  });

  it('does not hijack navigation to an unrelated queued recording when preferredImportId is a dropped pin-setup clip', async () => {
    const now = 1_700_000_050_000;
    const { files, remaining } = createMemoryFiles({
      'pin-setup.json': JSON.stringify({
        version: 1,
        importId: 'pin-setup',
        fileName: 'openwhispr-share-setup.wav',
        audioFile: 'pin-setup.wav',
        fileExtension: 'wav',
        createdAtMs: now - 1000,
      }),
      'pin-setup.wav': 'RIFF...',
      'queued-real.json': JSON.stringify({
        version: 1,
        importId: 'queued-real',
        fileName: 'PTT-20261225-WA0001.opus',
        audioFile: 'queued-real.opus',
        fileExtension: 'opus',
        createdAtMs: now - 5000,
      }),
      'queued-real.opus': 'OggS...',
    });
    const importCallAudio = jest.fn(async () => ({ id: 99 }));

    const result = await drainSharedCallImports({
      preferredImportId: 'pin-setup',
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(importCallAudio).not.toHaveBeenCalled();
    expect(result.primaryNoteId).toBeNull();
    expect(result.dropped).toBe(1);
    expect(remaining()).toEqual(['queued-real.json', 'queued-real.opus']);
  });

  it('drops a stale pin-setup clip while still importing real recordings in a normal drain', async () => {
    const now = 1_700_000_050_000;
    const { files, remaining } = createMemoryFiles({
      'pin-setup.json': JSON.stringify({
        version: 1,
        importId: 'pin-setup',
        fileName: 'OpenWhispr-Share-Setup.wav',
        audioFile: 'pin-setup.wav',
        fileExtension: 'wav',
        createdAtMs: now - 2000,
      }),
      'pin-setup.wav': 'RIFF...',
      'real-call.json': JSON.stringify({
        version: 1,
        importId: 'real-call',
        fileName: 'PTT-20261225-WA0002.opus',
        audioFile: 'real-call.opus',
        fileExtension: 'opus',
        createdAtMs: now - 1000,
      }),
      'real-call.opus': 'OggS...',
    });
    const importCallAudio = jest.fn(async () => ({ id: 42 }));

    const result = await drainSharedCallImports({
      deps: {
        files,
        now: () => now,
        canImport: () => true,
        importCallAudio,
      },
    });

    expect(importCallAudio).toHaveBeenCalledTimes(1);
    expect(result.primaryNoteId).toBe(42);
    expect(result.importedNoteIds).toEqual([42]);
    expect(result.dropped).toBe(1);
    expect(remaining()).toEqual([]);
  });
});

describe('config hydration checks', () => {
  it('keeps isConfigHydrated true even after an updateConfig error and false before loadConfig succeeds', () => {
    setMockConfigState({ config: null, hydrated: false, loadError: null, error: null });
    expect(isConfigHydrated()).toBe(false);

    setMockConfigState({ config: {}, hydrated: true, loadError: null, error: 'save failed' });
    expect(isConfigHydrated()).toBe(true);

    setMockConfigState({
      config: {},
      hydrated: false,
      loadError: 'read failed',
      error: 'read failed',
    });
    expect(isConfigHydrated()).toBe(false);

    setMockConfigState({
      config: {},
      hydrated: true,
      loadError: 'read failed',
      error: 'read failed',
    });
    expect(isConfigHydrated()).toBe(false);
  });

  it('triggers one recovery loadConfig when loadError is set and resolves true on recovery', async () => {
    setMockConfigState({
      config: { defaultMode: 'cloud' },
      hydrated: false,
      loadError: 'disk busy',
      isLoading: false,
    });
    mockLoadConfig.mockImplementationOnce(async () => {
      setMockConfigState({ isLoading: true, loadError: null });
      setMockConfigState({ config: { defaultMode: 'private' }, hydrated: true, isLoading: false });
    });

    const hydrated = await waitForConfigHydrated(5_000);
    expect(hydrated).toBe(true);
    expect(mockLoadConfig).toHaveBeenCalledTimes(1);
  });

  it('resolves false immediately instead of waiting for timeout when recovery loadConfig still fails', async () => {
    jest.useFakeTimers();
    try {
      setMockConfigState({
        config: { defaultMode: 'cloud' },
        hydrated: false,
        loadError: 'disk busy',
        isLoading: false,
      });
      mockLoadConfig.mockImplementationOnce(async () => {
        setMockConfigState({ isLoading: true, loadError: null });
        setMockConfigState({ hydrated: false, loadError: 'still broken', isLoading: false });
      });

      let settled = false;
      const pending = waitForConfigHydrated(5_000).then((value) => {
        settled = true;
        return value;
      });

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(true);
      expect(await pending).toBe(false);
      expect(mockLoadConfig).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('owner sync and sign-out cleanup', () => {
  it('writes accountId for signed-in users and guests and deletes the owner file when signed out', async () => {
    mockContainerPath = '/var/mobile/AppGroup';
    const ownerUri = 'file:///var/mobile/AppGroup/shared-call-owner.json';

    mockAuthState = { isInitialized: true, user: { id: 'user-99' }, isGuest: false };
    await syncSharedCallImportOwner();
    expect(mockFsFiles.get(ownerUri)).toBe(JSON.stringify({ accountId: 'user-99' }));

    mockAuthState = { isInitialized: true, user: null, isGuest: true };
    await syncSharedCallImportOwner();
    expect(mockFsFiles.get(ownerUri)).toBe(JSON.stringify({ accountId: 'guest' }));

    mockAuthState = { isInitialized: true, user: null, isGuest: false };
    await syncSharedCallImportOwner();
    expect(mockFsFiles.has(ownerUri)).toBe(false);
  });

  it('clearSharedCallImports deletes staged files and the owner file without throwing when container is absent', async () => {
    await expect(clearSharedCallImports()).resolves.toBeUndefined();

    mockContainerPath = '/var/mobile/AppGroup';
    mockFsFiles.set('file:///var/mobile/AppGroup/shared-call-owner.json', '{"accountId":"u1"}');
    mockFsFiles.set('file:///var/mobile/AppGroup/shared-imports/a.json', '{}');
    mockFsFiles.set('file:///var/mobile/AppGroup/shared-imports/a.m4a', 'bytes');

    await clearSharedCallImports();
    expect([...mockFsFiles.keys()]).toEqual([]);
  });
});

describe('startSharedCallImportOutbox', () => {
  const flushAsync = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  const seedStagedFile = (importId: string): void => {
    const dir = 'file:///var/mobile/AppGroup/shared-imports/';
    mockFsFiles.set(
      `${dir}${importId}.json`,
      JSON.stringify({
        version: 1,
        importId,
        fileName: 'Call.m4a',
        audioFile: `${importId}.m4a`,
        fileExtension: 'm4a',
        createdAtMs: Date.now() - 1_000,
        ownerAccountId: 'user-1',
      }),
    );
    mockFsFiles.set(`${dir}${importId}.m4a`, 'audio-bytes');
  };

  const emitAppState = (state: string): void => {
    mockAppStateCurrent = state;
    for (const listener of mockAppStateListeners) listener(state);
  };

  beforeEach(() => {
    mockContainerPath = '/var/mobile/AppGroup';
    mockAuthState = { isInitialized: true, user: { id: 'user-1' }, isGuest: false };
  });

  it('suppresses Alert.alert when ImportCallScreen owns the screen or errors were already handled', async () => {
    seedStagedFile('call-1');
    mockImportAudioIntoMeetingNote.mockRejectedValue(
      new CallImportError('MEETING_ACTIVE', 'Finish your current meeting first.'),
    );

    const release = acquireImportCallScreenOwnership();
    const stop = startSharedCallImportOutbox();
    try {
      await flushAsync();

      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(1);
      expect(mockAlert).not.toHaveBeenCalled();

      markOutboxErrorsHandled({ 'call-1': 'Finish your current meeting first.' });
      release();

      emitAppState('background');
      emitAppState('active');
      await flushAsync();

      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(2);
      expect(mockAlert).not.toHaveBeenCalled();
    } finally {
      release();
      stop();
    }
  });

  it('skips draining on cold start while keyboard handoff is active or checking initial URL', async () => {
    seedStagedFile('call-cold-handoff');
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 91 });

    mockHandoffState = { isActive: true, isCheckingInitialUrl: false };
    const stopActive = startSharedCallImportOutbox();
    try {
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    } finally {
      stopActive();
    }

    mockHandoffState = { isActive: false, isCheckingInitialUrl: true };
    const stopChecking = startSharedCallImportOutbox();
    try {
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
    } finally {
      stopChecking();
    }
  });

  it('automatically drains on cold start once isCheckingInitialUrl flips to false without needing a background cycle', async () => {
    seedStagedFile('call-cold-recover');
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 92 });

    mockHandoffState = { isActive: false, isCheckingInitialUrl: true };
    const stop = startSharedCallImportOutbox();
    try {
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).not.toHaveBeenCalled();
      expect(mockHandoffListeners.size).toBe(1);

      setMockHandoffState({ isCheckingInitialUrl: false });
      await flushAsync();

      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(1);
      expect(mockHandoffListeners.size).toBe(0);
    } finally {
      stop();
    }
  });

  it('skips draining on background->active during keyboard handoff and drains once handoff clears', async () => {
    seedStagedFile('call-handoff');
    mockImportAudioIntoMeetingNote.mockResolvedValue({ id: 77 });

    const stop = startSharedCallImportOutbox();
    try {
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(1);

      seedStagedFile('call-handoff-2');
      mockHandoffState = { isActive: true, isCheckingInitialUrl: false };
      emitAppState('background');
      emitAppState('active');
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(1);

      mockHandoffState = { isActive: false, isCheckingInitialUrl: true };
      emitAppState('background');
      emitAppState('active');
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(1);

      mockHandoffState = { isActive: false, isCheckingInitialUrl: false };
      emitAppState('background');
      emitAppState('active');
      await flushAsync();
      expect(mockImportAudioIntoMeetingNote).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it('suppresses repeated identical error alerts but re-alerts when the error for the same importId changes', async () => {
    seedStagedFile('call-change');
    mockImportAudioIntoMeetingNote.mockRejectedValueOnce(
      new CallImportError('MEETING_ACTIVE', 'Finish your current meeting first.'),
    );
    mockImportAudioIntoMeetingNote.mockRejectedValueOnce(
      new CallImportError('MEETING_ACTIVE', 'Finish your current meeting first.'),
    );
    mockImportAudioIntoMeetingNote.mockRejectedValueOnce(
      new CallImportError('LOCAL_MODEL_REQUIRED', 'Download an on-device speech model.'),
    );

    const stop = startSharedCallImportOutbox();
    try {
      await flushAsync();
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert).toHaveBeenLastCalledWith(
        "Couldn't import call recording",
        'Finish your current meeting first.',
      );

      emitAppState('background');
      emitAppState('active');
      await flushAsync();
      expect(mockAlert).toHaveBeenCalledTimes(1);

      emitAppState('background');
      emitAppState('active');
      await flushAsync();
      expect(mockAlert).toHaveBeenCalledTimes(2);
      expect(mockAlert).toHaveBeenLastCalledWith(
        "Couldn't import call recording",
        'Download an on-device speech model.',
      );
    } finally {
      stop();
    }
  });

  it('does not alert after stop() is called while an outbox drain is still in flight', async () => {
    seedStagedFile('call-stop');
    let rejectImport!: (err: Error) => void;
    mockImportAudioIntoMeetingNote.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectImport = reject;
        }),
    );

    const stop = startSharedCallImportOutbox();
    try {
      await flushAsync();
      stop();

      rejectImport(new CallImportError('MEETING_ACTIVE', 'Finish your current meeting first.'));
      await flushAsync();

      expect(mockAlert).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('claimUnhandledOutboxError claims once per (importId, message) and allows re-alerting on message change', () => {
    expect(claimUnhandledOutboxError('call-claim', 'First error')).toBe(true);
    expect(claimUnhandledOutboxError('call-claim', 'First error')).toBe(false);
    expect(claimUnhandledOutboxError('call-claim', 'Different error')).toBe(true);
    expect(claimUnhandledOutboxError(undefined, 'Anonymous error')).toBe(true);
  });
});
