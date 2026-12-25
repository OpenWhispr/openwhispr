import * as FileSystem from 'expo-file-system/legacy';
import { AppState } from 'react-native';
import {
  KEYBOARD_BYOK_GUEST,
  KEYBOARD_OPENAI_CREDENTIAL,
  KEYBOARD_OPENAI_ENDPOINT,
  keyboardOpenAIOwner,
} from '@/lib/keyboardDirectOpenAI';
import { captureDictationContext, recordDictationCompleted } from '@/lib/productEvents';
import {
  findActiveStyleRule,
  normalizeStyleRule,
  PRESET_STYLE_TONES,
  type PresetStyleTone,
} from '@/lib/keyboardStyleRules';
import { translationFailureReason } from '@/lib/keyboardTranslation';
import { countSpokenWords } from '@/lib/wordCount';
import { normalizeSpokenDurationMs } from '@/lib/dictationStats';
import { CLEANUP_OFF } from '@/config/constants';
import { useAuthStore } from '@/store/useAuthStore';
import {
  getPendingTranscriptReconcile,
  useTranscriptStore,
  type AddTranscriptInput,
  type FailedTranscriptInput,
} from '@/store/useTranscriptStore';
import type { KeyboardStyleRule, KeyboardTone, TranscriptionProvider } from '@/types';
import { AppGroupStorage } from '../../modules/app-group-storage/src';

/** The keyboard's folder in the App Group container (DirectDictationStore.folderName). */
export const KEYBOARD_DIRECT_FOLDER = 'direct-dictations';
/** A pending dictation this old won't be resumed by the keyboard (resumeWindowMs). */
const RESUME_WINDOW_MS = 10 * 60 * 1000;
// Direct capture writes mono Int16 PCM at 16 kHz.
const PCM_BYTES_PER_SECOND = 16_000 * 2;
const FAILED_MESSAGE = "Couldn't transcribe. Tap to retry.";
const JOB_FILE_SUFFIXES = ['pcm', 'body', 'm4a', 'partial.m4a', 'wav'] as const;

// Bumped when history is cleared so an in-flight drain stops before writing pre-clear dictations.
let clearGeneration = 0;

async function removeOutboxJob(files: OutboxFiles, jobId: string): Promise<void> {
  await Promise.all(JOB_FILE_SUFFIXES.map((suffix) => files.remove(`${jobId}.${suffix}`)));
  // Keep the manifest discoverable until all its files have been removed.
  await files.remove(`${jobId}.json`);
}

/** One dictation the keyboard handled (plugins/keyboard-extension/ios/DirectDictationStore.swift). */
interface DirectDictationRecord {
  jobId: string;
  status: 'pending' | 'completed' | 'failed';
  userId: string;
  startedAtMs: number;
  completedAtMs?: number | null;
  durationMs?: number;
  tone?: string;
  styleRuleId?: string | null;
  /** Frozen DirectStyleRule snapshot captured by the keyboard when the take started. */
  styleRule?: {
    id: string;
    mode: string;
    tone?: string | null;
    customStyle?: string | null;
    language?: string | null;
    translationTarget?: string | null;
    translationLabel?: string | null;
  } | null;
  text?: string | null;
  originalText?: string | null;
  cleanupApplied?: boolean | null;
  /**
   * "cloud", "openai", "openwhispr-ribbon-1", "parakeet-v2", "parakeet-v3" or "parakeet-110m"; none
   * on records from before Local existed.
   */
  engine?: string;
  openAIModel?: string | null;
  openAICleanupModel?: string | null;
  openAIAppleCleanup?: boolean | null;
  /** The keyboard's target when the dictation started. */
  translationTarget?: string | null;
  /** Set only when `text` is the translation. */
  translatedTo?: string | null;
  /** The take had a target and `text` was left untranslated (an unchanged reply doesn't count). */
  translationFailed?: boolean | null;
}

export interface OutboxFiles {
  list(): Promise<string[]>;
  read(name: string): Promise<string | null>;
  size(name: string): Promise<number | null>;
  remove(name: string): Promise<void>;
  uri(name: string): string;
}

export interface OutboxDeps {
  /** Null when the App Group container can't be reached. */
  files: OutboxFiles | null;
  now: () => number;
  /** `keyboardOpenAIOwner`; null for nobody, and until sign-in is restored. */
  userId: () => string | null;
  hasTranscript: (jobId: string) => Promise<boolean>;
  addTranscript: (input: AddTranscriptInput, mayWrite: () => boolean) => Promise<void>;
  addFailedTranscript: (input: FailedTranscriptInput, mayWrite: () => boolean) => Promise<void>;
  recordCompleted: (input: {
    captureId: string;
    words: number | null;
    occurredAt: number;
    provider: TranscriptionProvider;
  }) => void;
  /** Wraps a raw 16 kHz take in a WAV file beside it; false when it couldn't. */
  wrapPcmAsWav: (pcmName: string, wavName: string) => Promise<boolean>;
  /** Looks up an enabled custom style rule by id for failed-take retry; optional in tests. */
  resolveStyleRule?: (ruleId: string) => KeyboardStyleRule | null;
  /** Waits for any in-flight account-switch transcript wipe before importing rows. */
  waitForAccountReconcile?: () => Promise<void> | null;
}

export interface OutboxResult {
  completed: number;
  failed: number;
  dropped: number;
}

function parseRecord(json: string | null): DirectDictationRecord | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<DirectDictationRecord>;
    if (
      typeof value.jobId !== 'string' ||
      typeof value.userId !== 'string' ||
      typeof value.startedAtMs !== 'number' ||
      !['pending', 'completed', 'failed'].includes(value.status as string)
    ) {
      return null;
    }
    return value as DirectDictationRecord;
  } catch {
    return null;
  }
}

// A take recorded for the keyboard's own Local engine. It must never reach the network, so its
// failed row is marked localOnly: Retry then stays On-Device whatever mode is on. Only "cloud" (or
// no engine, from before Local existed) is Cloud: an engine this build doesn't know stays local.
function isLocalTake(record: DirectDictationRecord): boolean {
  return record.engine != null && record.engine !== 'cloud' && record.engine !== 'openai';
}

// The spoken instruction of a voice assistant request the keyboard ran itself
// (DirectDictationRecord.assistantEngine). It is never a dictation: no History row, no retry.
function isAssistantTake(record: DirectDictationRecord): boolean {
  return record.engine === 'assistant';
}

function styleRuleFromRecord(
  record: DirectDictationRecord,
  resolveById?: (ruleId: string) => KeyboardStyleRule | null,
): KeyboardStyleRule | undefined {
  if (record.styleRule) {
    const raw = record.styleRule;
    const style =
      raw.mode === 'raw'
        ? { mode: 'raw' as const }
        : raw.mode === 'preset' &&
            typeof raw.tone === 'string' &&
            PRESET_STYLE_TONES.includes(raw.tone as PresetStyleTone)
          ? { mode: 'preset' as const, tone: raw.tone as PresetStyleTone }
          : raw.mode === 'custom' && typeof raw.customStyle === 'string'
            ? { mode: 'custom' as const, instruction: raw.customStyle }
            : { mode: 'default' as const };
    const normalized = normalizeStyleRule({
      id: raw.id,
      name: raw.id,
      enabled: true,
      style,
      overrides: {
        language: raw.language ?? undefined,
        translationTarget: raw.translationTarget ?? undefined,
      },
    });
    if (normalized) return normalized;
  }
  if (record.styleRuleId && resolveById) {
    return resolveById(record.styleRuleId) ?? undefined;
  }
  return undefined;
}

// Never translated by the keyboard, so this is the row's only warning. A raw style rule asks for
// no cleanup.
function openAICleanupFailed(record: DirectDictationRecord): boolean {
  return (
    record.engine === 'openai' &&
    Boolean(record.openAICleanupModel || record.openAIAppleCleanup) &&
    record.cleanupApplied === false &&
    record.styleRule?.mode !== 'raw'
  );
}

function durationSeconds(record: DirectDictationRecord): number | undefined {
  return record.durationMs ? record.durationMs / 1000 : undefined;
}

/**
 * Brings the keyboard's own dictations into History and the word counters. Usage needs nothing:
 * the server counted the words of a Cloud take, and a Local take uses no plan. A Local take that
 * failed or was cut off becomes a row that retries On-Device; nothing here uploads anything.
 */
export async function drainKeyboardDirectOutbox(
  deps: OutboxDeps = defaultOutboxDeps(),
  isActive: () => boolean = () => true,
): Promise<OutboxResult> {
  const result: OutboxResult = { completed: 0, failed: 0, dropped: 0 };
  const { files } = deps;
  const userId = deps.userId();
  // Signed out: a record may be the next account's, so it waits.
  if (!files || !userId) return result;

  const mayWrite = (): boolean => isActive() && deps.userId() === userId;
  const pendingReconcile = deps.waitForAccountReconcile?.();
  if (pendingReconcile) {
    await pendingReconcile;
    if (!mayWrite()) return result;
  }
  const names = await files.list();
  const removeJob = (jobId: string): Promise<void> => removeOutboxJob(files, jobId);

  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const record = parseRecord(await files.read(name));
    if (!mayWrite()) break;
    if (!record || name !== `${record.jobId}.json`) continue;

    // A guest's takes join the account they sign in to, as the rest of their History does. An
    // account's wait while a guest uses the app, since it may sign in again.
    if (record.userId !== userId && record.userId !== KEYBOARD_BYOK_GUEST) {
      if (userId === KEYBOARD_BYOK_GUEST) continue;
      await removeJob(record.jobId);
      result.dropped += 1;
      continue;
    }
    // The keyboard may still send it when it next appears.
    if (record.status === 'pending' && deps.now() - record.startedAtMs < RESUME_WINDOW_MS) continue;

    // The keyboard removes these itself; one it was killed over is only leftover audio.
    if (isAssistantTake(record)) {
      await removeJob(record.jobId);
      result.dropped += 1;
      continue;
    }

    const imported = await deps.hasTranscript(record.jobId);
    if (!mayWrite()) break;
    if (imported) {
      await removeJob(record.jobId);
      continue;
    }

    const provider: TranscriptionProvider =
      record.engine === 'openai' ? 'byok' : isLocalTake(record) ? 'local' : 'cloud';
    // Freeze the original provider/model for Retry. Only references, no key, in History.
    const providerRoute = (modelId: string, scope: 'dictation' | 'cleanup') => ({
      mode: 'providers' as const,
      scope,
      providerId: 'openai',
      modelId,
      endpoint: KEYBOARD_OPENAI_ENDPOINT,
      credentialRef: KEYBOARD_OPENAI_CREDENTIAL,
    });
    const byokRoutes =
      provider === 'byok'
        ? {
            ...(typeof record.openAIModel === 'string' && record.openAIModel.trim()
              ? { inferenceRoute: providerRoute(record.openAIModel, 'dictation') }
              : {}),
            ...(typeof record.openAICleanupModel === 'string' && record.openAICleanupModel.trim()
              ? { cleanupRoute: providerRoute(record.openAICleanupModel, 'cleanup') }
              : record.openAIAppleCleanup
                ? {
                    cleanupRoute: {
                      mode: 'local' as const,
                      scope: 'cleanup' as const,
                      modelId: 'apple-fm',
                    },
                  }
                : { cleanupUnavailable: CLEANUP_OFF }),
          }
        : {};
    if (record.status === 'completed' && record.text) {
      const occurredAt = record.completedAtMs ?? record.startedAtMs;
      const spokenDurationMs = normalizeSpokenDurationMs(record.durationMs);
      await deps.addTranscript(
        {
          id: record.jobId,
          jobId: record.jobId,
          text: record.text,
          originalText: record.originalText ?? record.text,
          provider,
          ...byokRoutes,
          ...(provider === 'local' ? { localOnly: true } : {}),
          requestContext: 'keyboard',
          keyboardTone: (record.tone ?? 'default') as KeyboardTone,
          translatedTo: record.translatedTo ?? undefined,
          cleanupWarning:
            record.translationFailed && record.translationTarget
              ? translationFailureReason(record.translationTarget)
              : openAICleanupFailed(record)
                ? 'Cleanup failed. Your raw transcript is saved.'
                : undefined,
          duration: durationSeconds(record),
          ...(spokenDurationMs !== undefined ? { spokenDurationMs } : {}),
          createdAt: occurredAt,
        },
        mayWrite,
      );
      if (!mayWrite()) break;
      // Words dictated as a guest before sign-up never count toward the signed-in account's funnel.
      if (record.userId !== KEYBOARD_BYOK_GUEST) {
        deps.recordCompleted({
          captureId: record.jobId,
          words: countSpokenWords(record.originalText ?? record.text),
          occurredAt,
          provider,
        });
      }
      await removeJob(record.jobId);
      result.completed += 1;
      continue;
    }

    // Failed, or pending past the keyboard's window: a row the user can retry, if the audio is
    // there. A keyboard killed before encoding left only its raw take, which becomes a WAV.
    const audio = await retryableAudio(record.jobId, files, deps);
    if (!mayWrite()) break;
    if (audio === 'retry') continue;
    if (!audio) {
      await removeJob(record.jobId);
      result.dropped += 1;
      continue;
    }
    const failedSpokenDurationMs =
      normalizeSpokenDurationMs(record.durationMs) ??
      normalizeSpokenDurationMs(audio.duration ? audio.duration * 1000 : undefined);
    const keyboardStyleRule = styleRuleFromRecord(record, deps.resolveStyleRule);
    await deps.addFailedTranscript(
      {
        id: record.jobId,
        jobId: record.jobId,
        audioUrl: files.uri(audio.name),
        audioFileName: audio.name,
        audioMimeType: audio.mimeType,
        duration: durationSeconds(record) ?? audio.duration,
        ...(failedSpokenDurationMs !== undefined
          ? { spokenDurationMs: failedSpokenDurationMs }
          : {}),
        provider,
        ...byokRoutes,
        ...(provider === 'local' ? { localOnly: true } : {}),
        requestContext: 'keyboard',
        keyboardTone:
          record.styleRule || record.styleRuleId
            ? 'default'
            : ((record.tone ?? 'default') as KeyboardTone),
        ...(keyboardStyleRule ? { keyboardStyleRule } : {}),
        // Nothing was translated yet: the target it was recorded with, so a retry translates it.
        // A Local take never has one (translating is a network request), so even a record that
        // claims a target retries on the device without it.
        translationTarget:
          provider === 'local' ? undefined : (record.translationTarget ?? undefined),
        errorMessage: FAILED_MESSAGE,
        createdAt: record.startedAtMs,
      },
      mayWrite,
    );
    if (!mayWrite()) break;
    await removeJob(record.jobId);
    result.failed += 1;
  }
  return result;
}

async function retryableAudio(
  jobId: string,
  files: OutboxFiles,
  deps: OutboxDeps,
): Promise<{ name: string; mimeType: string; duration?: number } | 'retry' | null> {
  const encoded = `${jobId}.m4a`;
  if (await files.size(encoded)) return { name: encoded, mimeType: 'audio/mp4' };
  const raw = `${jobId}.pcm`;
  const wav = `${jobId}.wav`;
  const rawBytes = await files.size(raw);
  if (!rawBytes) return null;
  if (!(await deps.wrapPcmAsWav(raw, wav))) return 'retry';
  return { name: wav, mimeType: 'audio/wav', duration: rawBytes / PCM_BYTES_PER_SECOND };
}

function directFolderPath(): string | null {
  const container = AppGroupStorage.getAppGroupContainerPath();
  return container ? `${container.replace(/\/$/, '')}/${KEYBOARD_DIRECT_FOLDER}` : null;
}

function appGroupFiles(): OutboxFiles | null {
  const path = directFolderPath();
  if (!path) return null;
  const folder = `file://${path}/`;
  return {
    list: () => FileSystem.readDirectoryAsync(folder).catch(() => [] as string[]),
    read: (name) => FileSystem.readAsStringAsync(`${folder}${name}`).catch(() => null),
    size: async (name) => {
      const info = await FileSystem.getInfoAsync(`${folder}${name}`);
      return info.exists ? info.size : null;
    },
    remove: (name) => FileSystem.deleteAsync(`${folder}${name}`, { idempotent: true }),
    uri: (name) => `${folder}${name}`,
  };
}

function defaultOutboxDeps(): OutboxDeps {
  return {
    files: appGroupFiles(),
    now: () => Date.now(),
    userId: () => keyboardOpenAIOwner(useAuthStore.getState()) ?? null,
    hasTranscript: async (jobId) => {
      const store = useTranscriptStore.getState();
      if (!store.isLoaded) await store.loadTranscripts();
      return useTranscriptStore
        .getState()
        .transcripts.some((transcript) => transcript.id === jobId || transcript.jobId === jobId);
    },
    addTranscript: (input, mayWrite) =>
      useTranscriptStore.getState().addTranscript(input, mayWrite),
    addFailedTranscript: (input, mayWrite) =>
      useTranscriptStore.getState().addFailedTranscript(input, { mayWrite, keepSourceAudio: true }),
    wrapPcmAsWav: async (pcmName, wavName) => {
      const path = directFolderPath();
      return path
        ? AppGroupStorage.wrapPcmAsWav(`${path}/${pcmName}`, `${path}/${wavName}`)
        : false;
    },
    resolveStyleRule: (ruleId) => {
      const { readConfiguredStyleRules } =
        require('@/lib/keyboardToneSync') as typeof import('@/lib/keyboardToneSync');
      return findActiveStyleRule(readConfiguredStyleRules(), ruleId);
    },
    waitForAccountReconcile: () => getPendingTranscriptReconcile?.() ?? null,
    recordCompleted: ({ captureId, words, occurredAt, provider }) =>
      recordDictationCompleted({
        context: captureDictationContext(),
        captureId,
        words,
        provider,
        source: 'keyboard',
        retranscribe: false,
        occurredAt,
      }),
  };
}

/**
 * Drops every dictation queued in the keyboard's direct outbox (and cancels any in-flight drain)
 * so cleared history cannot be restored later. Non-dictation files such as model logs stay put.
 */
export async function clearKeyboardDirectOutbox(
  files: OutboxFiles | null = appGroupFiles(),
): Promise<void> {
  clearGeneration += 1;
  if (!files) return;
  const names = await files.list();
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const record = parseRecord(await files.read(name));
    if (!record || name !== `${record.jobId}.json`) continue;
    await removeOutboxJob(files, record.jobId);
  }
}

/** Drains at launch, whenever the app comes to the foreground, and when the account changes. */
export function startKeyboardDirectOutbox(): () => void {
  let lastUserId: string | null | undefined;
  let generation = 0;
  let stopped = false;
  let running = false;
  let pending = false;

  const drainOnce = (): void => {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = false;
    const started = generation;
    const clearStarted = clearGeneration;
    void drainKeyboardDirectOutbox(
      undefined,
      () => !stopped && generation === started && clearGeneration === clearStarted,
    )
      .catch(() => undefined)
      .finally(() => {
        running = false;
        if (pending) drainOnce();
      });
  };

  const onAuth = (): void => {
    const userId = keyboardOpenAIOwner(useAuthStore.getState());
    if (userId === undefined || userId === lastUserId) return;
    lastUserId = userId;
    generation += 1;
    if (userId) drainOnce();
  };
  onAuth();
  const unsubscribe = useAuthStore.subscribe(onAuth);
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') drainOnce();
  });
  return () => {
    stopped = true;
    unsubscribe();
    appState.remove();
  };
}
