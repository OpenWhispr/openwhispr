jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ isInitialized: true, user: null, isGuest: false }) },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({ config: {}, isLoading: false }),
    subscribe: () => () => undefined,
  },
}));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: { getState: () => ({ importAudioIntoMeetingNote: jest.fn() }) },
}));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: { getState: () => ({ finished: true }) },
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getAppGroupContainerPath: () => null },
}));

import {
  deriveImportedCallTitle,
  drainSharedCallImports,
  parseSharedCallImportManifest,
  resetSharedCallImportCache,
  toFriendlyCallImportError,
  type SharedImportFiles,
} from '@/lib/sharedCallImport';
import {
  capturePendingSharedImportId,
  consumePendingSharedImportId,
  isSharedImportHolding,
  isSharedImportLinkFresh,
  isSharedImportUrl,
  markSharedImportLink,
  setSharedImportHolding,
} from '@/lib/sharedCallImportLink';

function createMemoryFiles(
  entries: Record<string, string>,
  mtimes: Record<string, number> = {},
): {
  files: SharedImportFiles;
  remaining: () => string[];
} {
  const store = new Map<string, string>(Object.entries(entries));
  return {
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
  resetSharedCallImportCache();
  setSharedImportHolding(false);
  consumePendingSharedImportId();
});

describe('sharedCallImportLink', () => {
  it('recognizes import-call URLs across dev/prod schemes and relative paths', () => {
    expect(isSharedImportUrl('openwhispr://import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('openwhispr-dev://import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('/import-call?id=abc')).toBe(true);
    expect(isSharedImportUrl('openwhispr://keyboard-settings')).toBe(false);
    expect(isSharedImportUrl('https://try.openwhispr.com/creator')).toBe(false);
  });

  it('tracks freshness window and time-bounded holding state', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000_000);
    markSharedImportLink();
    expect(isSharedImportLinkFresh()).toBe(true);

    nowSpy.mockReturnValue(1_009_999);
    expect(isSharedImportLinkFresh()).toBe(true);

    nowSpy.mockReturnValue(1_010_000);
    expect(isSharedImportLinkFresh()).toBe(false);

    nowSpy.mockReturnValue(2_000_000);
    setSharedImportHolding(true);
    expect(isSharedImportHolding()).toBe(true);
    nowSpy.mockReturnValue(2_000_000 + 5 * 60 * 1000);
    expect(isSharedImportHolding()).toBe(false);

    nowSpy.mockRestore();
  });

  it('captures and consumes pending shared import ids across auth/onboarding gates', () => {
    capturePendingSharedImportId('openwhispr://import-call?id=call-42');
    expect(consumePendingSharedImportId()).toBe('call-42');
    expect(consumePendingSharedImportId()).toBeNull();
  });
});

describe('parseSharedCallImportManifest', () => {
  it('parses a valid manifest and trims fields', () => {
    const parsed = parseSharedCallImportManifest(
      JSON.stringify({
        version: 1,
        importId: 'abc-123',
        fileName: ' Call with Alex.m4a ',
        audioFile: 'abc-123.m4a',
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

  it('rejects path traversal and malformed payloads', () => {
    expect(parseSharedCallImportManifest('not-json')).toBeNull();
    expect(
      parseSharedCallImportManifest(
        JSON.stringify({
          version: 1,
          importId: 'abc',
          fileName: 'call.m4a',
          audioFile: '../escape.m4a',
          fileExtension: 'm4a',
          createdAtMs: 1000,
        }),
      ),
    ).toBeNull();
  });
});

describe('deriveImportedCallTitle', () => {
  it('prefers meaningful suggested titles or filenames', () => {
    expect(deriveImportedCallTitle('Call Recording.m4a', 'Call with Sarah')).toBe(
      'Call with Sarah',
    );
    expect(deriveImportedCallTitle('Investor Sync.m4a', null)).toBe('Investor Sync');
  });

  it.each([
    ['Call Recording.m4a', null],
    ['Call Recording 2.m4a', 'Audio Recording'],
    ['New Recording 14.m4a', null],
    ['PTT-20261210-WA0001.opus', null],
    ['2026-12-10 09-30-00.m4a', null],
    ['550e8400-e29b-41d4-a716-446655440000.m4a', null],
  ])('returns undefined for generic recording name (%s, %s) so AI titling runs', (file, title) => {
    expect(deriveImportedCallTitle(file, title)).toBeUndefined();
  });
});

describe('toFriendlyCallImportError', () => {
  it('masks raw AVFoundation transcode errors', () => {
    const err = Object.assign(new Error('AVAudioFile OSStatus -10875 /private/var/foo.m4a'), {
      code: 'AUDIO_TRANSCODE_ERROR',
    });
    expect(toFriendlyCallImportError(err)).toMatch(/M4A, WAV, or MP3/i);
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

    // Simulate _layout.tsx outbox draining first WITHOUT preferredImportId.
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

    // Now ImportCallScreen mounts and asks for preferredImportId = 'newer'.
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

  it('sweeps corrupt, missing-audio, stale (>24h) manifests, and aged orphaned audio while keeping fresh copies', async () => {
    const now = 48 * 60 * 60 * 1000;
    const { files, remaining } = createMemoryFiles(
      {
        'corrupt.json': '{bad json',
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
      },
      {
        'orphan-old.m4a': now - 20 * 60 * 1000,
        'orphan-fresh.m4a': now - 30 * 1000,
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

    expect(result.dropped).toBe(4);
    expect(importCallAudio).not.toHaveBeenCalled();
    expect(remaining()).toEqual(['orphan-fresh.m4a']);
  });

  it('preserves staged files on transient errors and removes them on permanent format errors', async () => {
    const now = 5_000_000;
    const { files, remaining } = createMemoryFiles({
      'transient.json': JSON.stringify({
        version: 1,
        importId: 'transient',
        fileName: 'Call A.m4a',
        audioFile: 'transient.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 2_000,
      }),
      'transient.m4a': 'bytes-a',
      'corrupt-audio.json': JSON.stringify({
        version: 1,
        importId: 'corrupt-audio',
        fileName: 'Bad.m4a',
        audioFile: 'corrupt-audio.m4a',
        fileExtension: 'm4a',
        createdAtMs: now - 1_000,
      }),
      'corrupt-audio.m4a': 'bytes-b',
    });

    const importCallAudio = jest.fn(async (input: { fileName: string }) => {
      if (input.fileName === 'Call A.m4a') {
        throw new Error('Disk temporarily busy');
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

    expect(result.dropped).toBe(1);
    expect(result.errorsByImportId.transient).toBe('Disk temporarily busy');
    expect(result.errorsByImportId['corrupt-audio']).toMatch(/M4A, WAV, or MP3/i);
    // Transient failure stays queued; permanent failure is swept.
    expect(remaining()).toEqual(['transient.json', 'transient.m4a']);
  });
});
