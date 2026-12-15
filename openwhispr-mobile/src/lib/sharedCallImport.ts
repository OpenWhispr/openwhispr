import * as FileSystem from 'expo-file-system/legacy';
import { Alert, AppState, Platform } from 'react-native';
import { Sentry } from '@/lib/sentry';
import {
  getCallImportErrorCode,
  isExpectedCallImportRefusal,
  toFriendlyCallImportError,
} from '@/lib/callImportError';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { AppGroupStorage } from '../../modules/app-group-storage/src';
export { deriveImportedCallTitle } from './importedCallTitle';
export { toFriendlyCallImportError } from './callImportError';

/** The Share Extension's staging folder inside the App Group container. */
export const SHARED_IMPORT_FOLDER = 'shared-imports';

/** Stale manifests or orphaned audio files older than this are swept on drain. */
const STALE_IMPORT_MS = 24 * 60 * 60 * 1000;
/** Grace window before sweeping manifest-less audio files so an active Share copy isn't touched. */
const ORPHAN_AUDIO_GRACE_MS = 10 * 60 * 1000;
const RECENT_MAP_CAP = 50;

export interface SharedCallImportManifest {
  version: 1;
  importId: string;
  fileName: string;
  audioFile: string;
  fileExtension: string;
  createdAtMs: number;
  suggestedTitle?: string | null;
}

export interface SharedImportFiles {
  list(): Promise<string[]>;
  /** Returns file text, `null` when invalid/missing, or throws on transient I/O errors. */
  read(name: string): Promise<string | null>;
  exists(name: string): Promise<boolean>;
  mtimeMs?(name: string): Promise<number | null>;
  remove(name: string): Promise<void>;
  uri(name: string): string;
}

export interface SharedCallImportDeps {
  files: SharedImportFiles | null;
  now: () => number;
  canImport: () => boolean;
  accountKey?: () => string;
  importCallAudio: (input: {
    audioUri: string;
    fileName: string;
    suggestedTitle?: string | null;
  }) => Promise<{ id: number }>;
}

export interface SharedCallDrainResult {
  importedNoteIds: number[];
  primaryNoteId: number | null;
  noteIdsByImportId: Record<string, number>;
  errorsByImportId: Record<string, string>;
  dropped: number;
}

const SAFE_ENTRY_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

const isSafeFilename = (name: unknown): name is string => {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return false;
  return SAFE_ENTRY_NAME_PATTERN.test(trimmed);
};

export function parseSharedCallImportManifest(
  json: string | null,
): SharedCallImportManifest | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<SharedCallImportManifest>;
    if (
      value.version !== 1 ||
      !isSafeFilename(value.importId) ||
      !isSafeFilename(value.audioFile) ||
      value.audioFile.trim().toLowerCase().endsWith('.json') ||
      typeof value.fileName !== 'string' ||
      !value.fileName.trim() ||
      typeof value.fileExtension !== 'string' ||
      !value.fileExtension.trim() ||
      typeof value.createdAtMs !== 'number' ||
      !Number.isFinite(value.createdAtMs)
    ) {
      return null;
    }
    return {
      version: 1,
      importId: value.importId.trim(),
      fileName: value.fileName.trim(),
      audioFile: value.audioFile.trim(),
      fileExtension: value.fileExtension.trim().toLowerCase(),
      createdAtMs: value.createdAtMs,
      suggestedTitle: typeof value.suggestedTitle === 'string' ? value.suggestedTitle.trim() : null,
    };
  } catch {
    return null;
  }
}

const PERMANENT_ERROR_CODES = new Set([
  'AUDIO_TRANSCODE_ERROR',
  'AUDIO_UNSUPPORTED_OGG_CODEC',
  'AUDIO_CHUNK_ERROR',
  'UNSUPPORTED_FORMAT',
  'EMPTY_AUDIO',
  'UNSUPPORTED_PLATFORM',
]);

function isPermanentImportError(error: unknown): boolean {
  const code = getCallImportErrorCode(error);
  if (code) {
    return PERMANENT_ERROR_CODES.has(code);
  }
  return false;
}

function createAppGroupSharedImportFiles(): SharedImportFiles | null {
  if (Platform.OS !== 'ios') return null;
  const containerPath = AppGroupStorage.getAppGroupContainerPath();
  if (!containerPath) return null;
  const base = containerPath.endsWith('/') ? containerPath : `${containerPath}/`;
  const dirUri = `${base.startsWith('file://') ? base : `file://${base}`}${SHARED_IMPORT_FOLDER}/`;

  return {
    uri: (name) => `${dirUri}${encodeURIComponent(name)}`,
    async list() {
      const info = await FileSystem.getInfoAsync(dirUri).catch(() => null);
      if (!info?.exists) return [];
      return FileSystem.readDirectoryAsync(dirUri).catch(() => []);
    },
    async read(name) {
      return FileSystem.readAsStringAsync(`${dirUri}${encodeURIComponent(name)}`);
    },
    async exists(name) {
      const info = await FileSystem.getInfoAsync(`${dirUri}${encodeURIComponent(name)}`).catch(
        () => null,
      );
      return Boolean(info?.exists);
    },
    async mtimeMs(name) {
      const info = await FileSystem.getInfoAsync(`${dirUri}${encodeURIComponent(name)}`).catch(
        () => null,
      );
      if (!info?.exists || !('modificationTime' in info)) return null;
      return typeof info.modificationTime === 'number' ? info.modificationTime * 1000 : null;
    },
    async remove(name) {
      await FileSystem.deleteAsync(`${dirUri}${encodeURIComponent(name)}`, {
        idempotent: true,
      }).catch(() => undefined);
    },
  };
}

export function isConfigHydrated(): boolean {
  const configState = useConfigStore.getState();
  return configState.config !== null && !configState.isLoading && !configState.error;
}

/** Waits until useConfigStore finishes hydrating so Private mode is never misread as Cloud on cold start. */
export function waitForConfigHydrated(timeoutMs = 5_000, signal?: AbortSignal): Promise<boolean> {
  if (isConfigHydrated()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(isConfigHydrated()), timeoutMs);
    const unsubscribe = useConfigStore.subscribe(() => {
      if (isConfigHydrated()) {
        finish(true);
      }
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function currentAuthAccountKey(): string {
  const auth = useAuthStore.getState();
  if (auth.user?.id) return `user:${auth.user.id}`;
  if (auth.isGuest) return 'guest';
  return 'signed-out';
}

function defaultDeps(): SharedCallImportDeps {
  return {
    files: createAppGroupSharedImportFiles(),
    now: () => Date.now(),
    accountKey: currentAuthAccountKey,
    // Wait for config hydration so Private mode is known before deciding Cloud vs. On-Device.
    canImport: () => {
      const auth = useAuthStore.getState();
      const onboarding = useOnboardingStore.getState();
      return (
        auth.isInitialized &&
        onboarding.finished &&
        isConfigHydrated() &&
        (Boolean(auth.user) || auth.isGuest)
      );
    },
    importCallAudio: (input) => useNotesStore.getState().importAudioIntoMeetingNote(input),
  };
}

// Tracks recent importId -> noteId (and error) across outbox and import-call.tsx so an
// outbox drain that finishes milliseconds ahead of ImportCallScreen still opens the exact note.
let recentCacheAccountKey = '';
const recentNoteByImportId = new Map<string, number>();
const recentErrorByImportId = new Map<string, string>();
const alertedOutboxErrors = new Set<string>();

function syncRecentCacheAccount(accountKey: string): void {
  if (recentCacheAccountKey === accountKey) return;
  recentCacheAccountKey = accountKey;
  recentNoteByImportId.clear();
  recentErrorByImportId.clear();
  alertedOutboxErrors.clear();
}

function rememberMapEntry<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > RECENT_MAP_CAP) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function resetSharedCallImportCache(): void {
  recentCacheAccountKey = '';
  recentNoteByImportId.clear();
  recentErrorByImportId.clear();
  alertedOutboxErrors.clear();
  drainInFlight = null;
}

let drainInFlight: Promise<SharedCallDrainResult> | null = null;

function resolveResultForPreferred(
  base: SharedCallDrainResult,
  preferredImportId: string | undefined,
): SharedCallDrainResult {
  if (!preferredImportId) return base;
  const mappedNoteId =
    base.noteIdsByImportId[preferredImportId] ??
    recentNoteByImportId.get(preferredImportId) ??
    null;
  const mappedError =
    base.errorsByImportId[preferredImportId] ?? recentErrorByImportId.get(preferredImportId);
  // When a specific preferredImportId failed, do not silently open a different note instead.
  const primaryNoteId =
    mappedNoteId !== null ? mappedNoteId : mappedError ? null : base.primaryNoteId;
  return {
    ...base,
    primaryNoteId,
    errorsByImportId:
      mappedError && !base.errorsByImportId[preferredImportId]
        ? { ...base.errorsByImportId, [preferredImportId]: mappedError }
        : base.errorsByImportId,
  };
}

function isPreferredSatisfied(
  base: SharedCallDrainResult,
  preferredImportId: string | undefined,
): boolean {
  if (!preferredImportId) return true;
  return (
    base.noteIdsByImportId[preferredImportId] !== undefined ||
    base.errorsByImportId[preferredImportId] !== undefined ||
    recentNoteByImportId.has(preferredImportId) ||
    recentErrorByImportId.has(preferredImportId)
  );
}

async function drainSharedCallImportsImpl(
  preferredImportId: string | undefined,
  deps: SharedCallImportDeps,
): Promise<SharedCallDrainResult> {
  syncRecentCacheAccount(deps.accountKey ? deps.accountKey() : currentAuthAccountKey());
  const empty: SharedCallDrainResult = {
    importedNoteIds: [],
    primaryNoteId: null,
    noteIdsByImportId: {},
    errorsByImportId: {},
    dropped: 0,
  };
  if (!deps.files || !deps.canImport()) return empty;

  const entries = await deps.files.list();
  if (entries.length === 0) return resolveResultForPreferred(empty, preferredImportId);

  const manifestNames = entries.filter((name) => name.endsWith('.json'));
  const nonManifestNames = entries.filter((name) => !name.endsWith('.json'));

  const valid: Array<{ manifestName: string; manifest: SharedCallImportManifest }> = [];
  const referencedAudioFiles = new Set<string>();
  let dropped = 0;
  const nowMs = deps.now();

  for (const manifestName of manifestNames) {
    let raw: string | null;
    try {
      raw = await deps.files.read(manifestName);
    } catch {
      // Transient filesystem read error — leave the manifest in place for the next pass.
      continue;
    }
    const manifest = parseSharedCallImportManifest(raw);
    if (!manifest || manifestName !== `${manifest.importId}.json`) {
      await deps.files.remove(manifestName);
      dropped += 1;
      continue;
    }
    const audioPresent = await deps.files.exists(manifest.audioFile);
    if (!audioPresent || nowMs - manifest.createdAtMs > STALE_IMPORT_MS) {
      await deps.files.remove(manifest.audioFile);
      await deps.files.remove(manifestName);
      dropped += 1;
      continue;
    }
    referencedAudioFiles.add(manifest.audioFile);
    valid.push({ manifestName, manifest });
  }

  // Sweep orphaned audio files left behind by a killed Share Extension or corrupt manifest,
  // respecting a grace window so an in-progress copy is never deleted.
  if (deps.files.mtimeMs) {
    for (const fileName of nonManifestNames) {
      if (referencedAudioFiles.has(fileName)) continue;
      const mtime = await deps.files.mtimeMs(fileName).catch(() => null);
      if (mtime !== null && nowMs - mtime > ORPHAN_AUDIO_GRACE_MS) {
        await deps.files.remove(fileName);
        dropped += 1;
      }
    }
  }

  valid.sort((a, b) => a.manifest.createdAtMs - b.manifest.createdAtMs);

  const importedNoteIds: number[] = [];
  const noteIdsByImportId: Record<string, number> = {};
  const errorsByImportId: Record<string, string> = {};
  let primaryNoteId: number | null = null;

  for (const { manifestName, manifest } of valid) {
    if (!deps.canImport()) break;
    try {
      const note = await deps.importCallAudio({
        audioUri: deps.files.uri(manifest.audioFile),
        fileName: manifest.fileName,
        suggestedTitle: manifest.suggestedTitle,
      });
      importedNoteIds.push(note.id);
      noteIdsByImportId[manifest.importId] = note.id;
      rememberMapEntry(recentNoteByImportId, manifest.importId, note.id);
      recentErrorByImportId.delete(manifest.importId);
      if (preferredImportId && manifest.importId === preferredImportId) {
        primaryNoteId = note.id;
      } else if (primaryNoteId === null) {
        primaryNoteId = note.id;
      }
      await deps.files.remove(manifest.audioFile);
      await deps.files.remove(manifestName);
    } catch (error) {
      if (!isExpectedCallImportRefusal(error)) {
        Sentry.captureException(error, {
          tags: { feature: 'shared-call-import', operation: 'drain' },
        });
      }
      const friendly = toFriendlyCallImportError(error);
      errorsByImportId[manifest.importId] = friendly;
      rememberMapEntry(recentErrorByImportId, manifest.importId, friendly);
      if (isPermanentImportError(error)) {
        await deps.files.remove(manifest.audioFile);
        await deps.files.remove(manifestName);
        dropped += 1;
      }
    }
  }

  return resolveResultForPreferred(
    { importedNoteIds, primaryNoteId, noteIdsByImportId, errorsByImportId, dropped },
    preferredImportId,
  );
}

/**
 * Drains audio recordings staged by OpenWhisprShare into Meeting Notes.
 * Concurrent calls share one in-flight run and re-drain if a newly shared preferredImportId
 * arrived after the in-flight pass already snapshotted the directory.
 */
export async function drainSharedCallImports(
  options: { preferredImportId?: string; deps?: SharedCallImportDeps } = {},
): Promise<SharedCallDrainResult> {
  if (drainInFlight) {
    const sharedResult = await drainInFlight;
    if (isPreferredSatisfied(sharedResult, options.preferredImportId)) {
      return resolveResultForPreferred(sharedResult, options.preferredImportId);
    }
    // A newer recording arrived while the first pass was running — run a follow-up pass.
    return drainSharedCallImports(options);
  }
  const resolvedDeps = options.deps ?? defaultDeps();
  const run = drainSharedCallImportsImpl(options.preferredImportId, resolvedDeps).finally(() => {
    if (drainInFlight === run) {
      drainInFlight = null;
    }
  });
  drainInFlight = run;
  return run;
}

/**
 * Watches foreground transitions on iOS so any recording shared while OpenWhispr was closed
 * (or if launching the host app from the Share Sheet failed) is automatically imported.
 */
export function startSharedCallImportOutbox(): () => void {
  if (Platform.OS !== 'ios') return () => undefined;

  const drainAndSurfaceErrors = (): void => {
    drainSharedCallImports()
      .then((result) => {
        if (AppState.currentState !== 'active') return;
        for (const [importId, message] of Object.entries(result.errorsByImportId)) {
          if (alertedOutboxErrors.has(importId)) continue;
          alertedOutboxErrors.add(importId);
          Alert.alert("Couldn't import call recording", message);
          break;
        }
      })
      .catch(() => undefined);
  };

  drainAndSurfaceErrors();

  // Only re-drain after a real background trip so Control Center / Face ID / StoreKit sheets
  // don't repeatedly retry transient errors.
  let backgrounded = false;
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'background') {
      backgrounded = true;
      return;
    }
    if (state === 'active' && backgrounded) {
      backgrounded = false;
      drainAndSurfaceErrors();
    }
  });

  return () => {
    subscription.remove();
  };
}
