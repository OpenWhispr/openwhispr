import * as FileSystem from 'expo-file-system/legacy';
import { Alert, AppState, Platform } from 'react-native';
import { Sentry } from '@/lib/sentry';
import {
  getCallImportErrorCode,
  isDiskFullCallImportError,
  isExpectedCallImportRefusal,
  toFriendlyCallImportError,
} from '@/lib/callImportError';
import { hasPendingSharedImportId } from '@/lib/sharedCallImportLink';
import { isShareSheetPinSetupFile } from '@/lib/shareSheetPinFile';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { AppGroupStorage } from '../../modules/app-group-storage/src';
export { toFriendlyCallImportError } from './callImportError';

/** The Share Extension's staging folder inside the App Group container. */
export const SHARED_IMPORT_FOLDER = 'shared-imports';
/** App Group file storing the active account/guest id for the Share Extension to stamp on manifests. */
export const SHARED_IMPORT_OWNER_FILE = 'shared-call-owner.json';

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
  ownerAccountId?: string | null;
}

export interface SharedImportFiles {
  list(): Promise<string[]>;
  /** Returns file text, `null` when missing, or throws on transient I/O errors. */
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
  currentAccountId?: () => string | null;
  isSameOwner?: (manifestOwnerId: string, currentOwnerId: string) => boolean;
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
    const ownerAccountId =
      typeof value.ownerAccountId === 'string' ? value.ownerAccountId.trim() || null : null;
    return {
      version: 1,
      importId: value.importId.trim(),
      fileName: value.fileName.trim(),
      audioFile: value.audioFile.trim(),
      fileExtension: value.fileExtension.trim().toLowerCase(),
      createdAtMs: value.createdAtMs,
      suggestedTitle:
        typeof value.suggestedTitle === 'string' ? value.suggestedTitle.trim() || null : null,
      ...(ownerAccountId !== null ? { ownerAccountId } : {}),
    };
  } catch {
    return null;
  }
}

// Only keep staged files queued across app launches for errors the user or a retry can resolve
// (ending an active meeting, downloading a local model, signing in, freeing disk space, transient
// SQLite locks, or account/mode switches). Unknown/unexpected errors are surfaced once and dropped
// so a broken import can never trap the user in a 24-hour repeated-alert loop on every app open.
const RECOVERABLE_ERROR_CODES = new Set([
  'MEETING_ACTIVE',
  'LOCAL_MODEL_REQUIRED',
  'ACCOUNT_REQUIRED',
  'ACCOUNT_CHANGED',
  'MODE_CHANGED',
]);

function isTransientSqliteLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\bSQLITE_(?:BUSY|LOCKED)\b|database is locked/i.test(message);
}

function isRecoverableImportError(error: unknown): boolean {
  if (isDiskFullCallImportError(error) || isTransientSqliteLockError(error)) return true;
  const code = getCallImportErrorCode(error);
  return code !== null && RECOVERABLE_ERROR_CODES.has(code);
}

function getAppGroupContainerDirUri(): string | null {
  if (Platform.OS !== 'ios') return null;
  const containerPath = AppGroupStorage.getAppGroupContainerPath();
  if (!containerPath) return null;
  const base = containerPath.endsWith('/') ? containerPath : `${containerPath}/`;
  if (base.startsWith('file://')) return base;
  const encodedPath = base.split('/').map(encodeURIComponent).join('/');
  return `file://${encodedPath}`;
}

function createAppGroupSharedImportFiles(): SharedImportFiles | null {
  const containerUri = getAppGroupContainerDirUri();
  if (!containerUri) return null;
  const dirUri = `${containerUri}${SHARED_IMPORT_FOLDER}/`;

  return {
    uri: (name) => `${dirUri}${encodeURIComponent(name)}`,
    async list() {
      const info = await FileSystem.getInfoAsync(dirUri).catch(() => null);
      if (!info?.exists) return [];
      return FileSystem.readDirectoryAsync(dirUri).catch(() => []);
    },
    async read(name) {
      const uri = `${dirUri}${encodeURIComponent(name)}`;
      const info = await FileSystem.getInfoAsync(uri).catch(() => null);
      if (info && !info.exists) return null;
      return FileSystem.readAsStringAsync(uri);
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
  return configState.hydrated && !configState.loadError && configState.config !== null;
}

/** Waits until useConfigStore finishes hydrating so Private mode is never misread as Cloud on cold start. */
export function waitForConfigHydrated(timeoutMs = 5_000, signal?: AbortSignal): Promise<boolean> {
  if (isConfigHydrated()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let recovering = false;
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
    const unsubscribe = useConfigStore.subscribe((state) => {
      if (isConfigHydrated()) {
        finish(true);
      } else if (!recovering && state.loadError && !state.isLoading) {
        finish(false);
      }
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    const current = useConfigStore.getState();
    if (current.loadError && !current.isLoading) {
      if (typeof current.loadConfig !== 'function') {
        finish(false);
        return;
      }
      recovering = true;
      Promise.resolve(current.loadConfig())
        .catch(() => undefined)
        .finally(() => {
          recovering = false;
          if (isConfigHydrated()) {
            finish(true);
          } else {
            const after = useConfigStore.getState();
            if (after.loadError && !after.isLoading) {
              finish(false);
            }
          }
        });
    }
  });
}

function currentAuthOwnerAccountId(): string | null {
  const auth = useAuthStore.getState();
  if (auth.user?.id) return auth.user.id;
  if (auth.isGuest) return 'guest';
  return null;
}

function currentAuthAccountKey(): string {
  const auth = useAuthStore.getState();
  if (auth.user?.id) return `user:${auth.user.id}`;
  if (auth.isGuest) return 'guest';
  return 'signed-out';
}

let ownerSyncQueue: Promise<void> = Promise.resolve();

/**
 * Mirrors the active account (or `'guest'`) into the App Group container so ShareViewController
 * can stamp `ownerAccountId` on staged manifests, and deletes the file when signed out.
 */
export function syncSharedCallImportOwner(): Promise<void> {
  const run = async (): Promise<void> => {
    const containerUri = getAppGroupContainerDirUri();
    if (!containerUri) return;
    const ownerUri = `${containerUri}${SHARED_IMPORT_OWNER_FILE}`;
    const accountId = currentAuthOwnerAccountId();
    try {
      if (accountId) {
        await FileSystem.writeAsStringAsync(ownerUri, JSON.stringify({ accountId }));
      } else {
        await FileSystem.deleteAsync(ownerUri, { idempotent: true });
      }
    } catch {
      // Best-effort — Share Extension handles an absent owner file gracefully.
    }
  };
  ownerSyncQueue = ownerSyncQueue.then(run, run);
  return ownerSyncQueue;
}

/** Subscribes to auth changes on iOS so `shared-call-owner.json` stays aligned with the signed-in account. */
export function startSharedCallImportOwnerSync(): () => void {
  if (Platform.OS !== 'ios') return () => undefined;
  let lastAccountId: string | null | undefined;
  const sync = (): void => {
    const auth = useAuthStore.getState();
    if (!auth.isInitialized) return;
    const next = currentAuthOwnerAccountId();
    if (next === lastAccountId) return;
    lastAccountId = next;
    syncSharedCallImportOwner().catch(() => undefined);
  };
  sync();
  return useAuthStore.subscribe(sync);
}

/** Deletes all staged shared call imports and the owner file from the App Group container (best-effort). */
export async function clearSharedCallImports(): Promise<void> {
  recentNoteByImportId.clear();
  recentErrorByImportId.clear();
  alertedOutboxErrors.clear();
  const containerUri = getAppGroupContainerDirUri();
  if (!containerUri) return;
  const dirUri = `${containerUri}${SHARED_IMPORT_FOLDER}/`;
  const ownerUri = `${containerUri}${SHARED_IMPORT_OWNER_FILE}`;
  try {
    const info = await FileSystem.getInfoAsync(dirUri).catch(() => null);
    if (info?.exists) {
      const entries = await FileSystem.readDirectoryAsync(dirUri).catch(() => []);
      await Promise.all(
        entries.map((entry) =>
          FileSystem.deleteAsync(`${dirUri}${encodeURIComponent(entry)}`, {
            idempotent: true,
          }).catch(() => undefined),
        ),
      );
    }
  } catch {
    // Best-effort cleanup on sign-out / account deletion.
  }
  const deleteOwner = (): Promise<void> =>
    FileSystem.deleteAsync(ownerUri, { idempotent: true }).catch(() => undefined);
  ownerSyncQueue = ownerSyncQueue.then(deleteOwner, deleteOwner);
  await ownerSyncQueue;
}

function defaultDeps(): SharedCallImportDeps {
  return {
    files: createAppGroupSharedImportFiles(),
    now: () => Date.now(),
    accountKey: currentAuthAccountKey,
    currentAccountId: currentAuthOwnerAccountId,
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
const alertedOutboxErrors = new Map<string, string>();
let activeImportCallScreens = 0;

/** Marks an active ImportCallScreen mount so the background outbox suppresses duplicate alerts. */
export function acquireImportCallScreenOwnership(): () => void {
  activeImportCallScreens += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeImportCallScreens = Math.max(0, activeImportCallScreens - 1);
  };
}

/**
 * Claims an error alert for `importId` so neither ImportCallScreen nor the background outbox
 * stacks a duplicate alert for the same failure. Returns false if already alerted.
 */
export function claimUnhandledOutboxError(importId: string | undefined, message: string): boolean {
  if (importId) {
    if (alertedOutboxErrors.get(importId) === message) {
      return false;
    }
    rememberMapEntry(alertedOutboxErrors, importId, message);
  }
  return true;
}

/** Records errors already surfaced by ImportCallScreen so the background outbox does not re-alert them. */
export function markOutboxErrorsHandled(errorsByImportId: Record<string, string>): void {
  for (const [importId, message] of Object.entries(errorsByImportId)) {
    rememberMapEntry(alertedOutboxErrors, importId, message);
  }
}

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
  activeImportCallScreens = 0;
  drainInFlight = null;
  ownerSyncQueue = Promise.resolve();
}

let drainInFlight: {
  promise: Promise<SharedCallDrainResult>;
  accountKey: string;
} | null = null;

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

function isLinkedAccountOwner(manifestOwnerId: string, currentOwnerId: string): boolean {
  try {
    const { isAccountLink } =
      require('@/sync/syncIdentity') as typeof import('@/sync/syncIdentity');
    return isAccountLink(manifestOwnerId, currentOwnerId);
  } catch {
    return false;
  }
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
  let droppedPreferredPinSetup = false;
  let hadTransientManifestReadError = false;
  const nowMs = deps.now();
  const currentAccountId = deps.currentAccountId
    ? deps.currentAccountId()
    : currentAuthOwnerAccountId();
  const isSameOwner = deps.isSameOwner ?? ((a, b) => a === b || isLinkedAccountOwner(a, b));

  for (const manifestName of manifestNames) {
    let raw: string | null;
    try {
      raw = await deps.files.read(manifestName);
    } catch {
      // If a manifest has been unreadable beyond the staleness window (e.g. corrupt non-UTF-8
      // bytes), sweep it so it doesn't permanently block the orphan-audio cleanup.
      const mtime = deps.files.mtimeMs
        ? await deps.files.mtimeMs(manifestName).catch(() => null)
        : null;
      if (mtime !== null && nowMs - mtime > STALE_IMPORT_MS) {
        await deps.files.remove(manifestName);
        dropped += 1;
        continue;
      }
      // Transient filesystem read error — leave the manifest in place for the next pass.
      hadTransientManifestReadError = true;
      continue;
    }
    const manifest = parseSharedCallImportManifest(raw);
    if (!manifest || manifestName !== `${manifest.importId}.json`) {
      await deps.files.remove(manifestName);
      dropped += 1;
      continue;
    }
    // Discard the silent placeholder clip if the user tapped OpenWhispr during the
    // "Pin to Share Sheet" setup flow (covers older native Share Extension binaries via OTA).
    if (isShareSheetPinSetupFile(manifest.fileName)) {
      await deps.files.remove(manifest.audioFile);
      await deps.files.remove(manifestName);
      dropped += 1;
      if (preferredImportId && manifest.importId === preferredImportId) {
        droppedPreferredPinSetup = true;
      }
      continue;
    }
    if (
      manifest.ownerAccountId &&
      !(currentAccountId !== null && isSameOwner(manifest.ownerAccountId, currentAccountId))
    ) {
      await deps.files.remove(manifest.audioFile);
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
  // respecting a grace window so an in-progress copy is never deleted (and a 24h window for
  // *.tmp staging files so active copies aren't raced while Jetsam-abandoned ones still clear).
  // Skip the sweep when any manifest had a transient read error so its audio isn't mistaken for an orphan.
  if (deps.files.mtimeMs && !hadTransientManifestReadError) {
    for (const fileName of nonManifestNames) {
      if (referencedAudioFiles.has(fileName)) continue;
      const mtime = await deps.files.mtimeMs(fileName).catch(() => null);
      const thresholdMs = fileName.toLowerCase().endsWith('.tmp')
        ? STALE_IMPORT_MS
        : ORPHAN_AUDIO_GRACE_MS;
      if (mtime !== null && nowMs - mtime > thresholdMs) {
        await deps.files.remove(fileName);
        dropped += 1;
      }
    }
  }

  // If this drain was triggered specifically for a dropped pin-setup deep link, return without
  // draining unrelated queued recordings so ImportCallScreen dismisses cleanly behind ImportCallSheet.
  if (droppedPreferredPinSetup) {
    return {
      importedNoteIds: [],
      primaryNoteId: null,
      noteIdsByImportId: {},
      errorsByImportId: {},
      dropped,
    };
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
      if (!isRecoverableImportError(error)) {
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
async function drainSharedCallImportsWithLimit(
  options: { preferredImportId?: string; deps?: SharedCallImportDeps },
  allowFollowUp: boolean,
): Promise<SharedCallDrainResult> {
  const resolvedDeps = options.deps ?? defaultDeps();
  const callerAccountKey = resolvedDeps.accountKey
    ? resolvedDeps.accountKey()
    : currentAuthAccountKey();

  if (drainInFlight) {
    const active = drainInFlight;
    const sharedResult = await active.promise;
    const sameAccount = active.accountKey === callerAccountKey;
    if (sameAccount && isPreferredSatisfied(sharedResult, options.preferredImportId)) {
      return resolveResultForPreferred(sharedResult, options.preferredImportId);
    }
    if (!allowFollowUp) {
      return sameAccount
        ? resolveResultForPreferred(sharedResult, options.preferredImportId)
        : {
            importedNoteIds: [],
            primaryNoteId: null,
            noteIdsByImportId: {},
            errorsByImportId: {},
            dropped: 0,
          };
    }
    // A newer recording arrived (or the active account switched) while the first pass ran —
    // run at most one follow-up pass per caller so a missing importId cannot loop unboundedly.
    return drainSharedCallImportsWithLimit(options, false);
  }

  let runEntry: { promise: Promise<SharedCallDrainResult>; accountKey: string };
  const promise = drainSharedCallImportsImpl(options.preferredImportId, resolvedDeps).finally(
    () => {
      if (drainInFlight === runEntry) {
        drainInFlight = null;
      }
    },
  );
  runEntry = { promise, accountKey: callerAccountKey };
  drainInFlight = runEntry;
  return promise;
}

export async function drainSharedCallImports(
  options: { preferredImportId?: string; deps?: SharedCallImportDeps } = {},
): Promise<SharedCallDrainResult> {
  return drainSharedCallImportsWithLimit(options, true);
}

/**
 * Watches foreground transitions on iOS so any recording shared while OpenWhispr was closed
 * (or if launching the host app from the Share Sheet failed) is automatically imported.
 */
export function startSharedCallImportOutbox(): () => void {
  if (Platform.OS !== 'ios') return () => undefined;

  let stopped = false;
  let stopHandoffWait: (() => void) | undefined;
  syncSharedCallImportOwner().catch(() => undefined);

  const drainAndSurfaceErrors = (): void => {
    const handoff = useHandoffStore.getState();
    if (handoff.isActive || handoff.isCheckingInitialUrl) return;
    drainSharedCallImports()
      .then((result) => {
        if (stopped || AppState.currentState !== 'active') return;
        if (activeImportCallScreens > 0 || hasPendingSharedImportId()) return;
        for (const [importId, message] of Object.entries(result.errorsByImportId)) {
          if (!claimUnhandledOutboxError(importId, message)) continue;
          Alert.alert("Couldn't import call recording", message);
          break;
        }
      })
      .catch(() => undefined);
  };

  if (useHandoffStore.getState().isCheckingInitialUrl) {
    stopHandoffWait = useHandoffStore.subscribe((state) => {
      if (stopped || state.isCheckingInitialUrl) return;
      stopHandoffWait?.();
      stopHandoffWait = undefined;
      if (!state.isActive) {
        drainAndSurfaceErrors();
      }
    });
  } else {
    drainAndSurfaceErrors();
  }

  // Only re-drain after a real background trip so Control Center / Face ID / StoreKit sheets
  // don't repeatedly retry transient errors, and skip keyboard dictation handoff bounces.
  let backgrounded = false;
  const subscription = AppState.addEventListener('change', (state) => {
    if (stopped) return;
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
    stopped = true;
    stopHandoffWait?.();
    stopHandoffWait = undefined;
    subscription.remove();
  };
}
