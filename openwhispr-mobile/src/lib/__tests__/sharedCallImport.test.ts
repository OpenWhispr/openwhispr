jest.mock('@/lib/sentry', () => ({
  Sentry: {
    captureException: jest.fn(),
    captureMessage: jest.fn(),
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ isInitialized: true, user: null, isGuest: false }) },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({ config: {}, isLoading: false, error: null }),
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

import { CallImportError, isExpectedCallImportRefusal } from '@/lib/callImportError';
import { Sentry } from '@/lib/sentry';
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

  it('sweeps corrupt, mismatched-name, missing-audio, stale (>24h) manifests, and aged orphaned audio while keeping fresh copies and transient read errors', async () => {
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
        'transient-io.json': 'placeholder',
      },
      {
        'orphan-old.m4a': now - 20 * 60 * 1000,
        'orphan-fresh.m4a': now - 30 * 1000,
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

    expect(result.dropped).toBe(5);
    expect(importCallAudio).not.toHaveBeenCalled();
    expect(remaining()).toEqual(['orphan-fresh.m4a', 'transient-io.json']);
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
});
