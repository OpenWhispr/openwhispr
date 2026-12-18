import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { create } from 'zustand';
import { useConfigStore } from '@/android/store/useConfigStore';
import { normalizeBaseUrl } from '@/android/shared/lib/providerEndpoints';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import type { CloudAccess } from '@/lib/inferenceModes';
import {
  getMobileProvidersForScope,
  type InferenceSelection,
} from '@/android/providers/mobileProviders';
import {
  scopedReasoningEffort,
  type ReasoningEffortLevel,
  type ReasoningTaskScope,
} from '@/android/providers/reasoningLevels';
import {
  getProviderCredential,
  getProviderCredentialReference,
  getProviderCredentialStatus,
  removeProviderCredential,
  setProviderCredential,
  subscribeProviderCredentialChanges,
} from '@/services/providers/ProviderCredentials';
import type { ProcessingMode, UserConfig } from '@/android/types';
import i18n from '../strings';
import {
  cancelAndroidDownload,
  downloadAndroidModel,
  modelBytes,
  modelReady,
  removeAndroidModel,
  useModelDownloads,
  type AndroidModelId,
} from '../models';
import { selectedCleanupModel, selectedTextModelFor } from '../cleanupSelection';
import { LIVE_MODEL, isLiveProvider, meetingKey } from '../providers/liveMeeting';
import { KEY_CHECK_DELAY_MS, type KeyCheckResult, type KeyProviderId } from '../settings/keyCheck';
import {
  KEY_PROVIDERS,
  SHEET_TASKS,
  providerCanRun,
  providerModels,
  runTaskOnKey,
  saveKey,
  savedKey,
  type SheetTask,
} from '../settings/ownKey';
import {
  applyDefault,
  markDefault,
  setTask,
  useProcessingDefault,
  type ProcessingDefault,
} from '../settings/processingDefault';
import { effectiveSelection } from '../settings/processingTasks';
import { showToast } from '../settings/kit';
import { settingsT, type SettingsT } from '../settings/strings';
import type { LucideIconName } from '@/components/ui/SystemIcon';
import { fableT } from './strings';
import { canTranscribeMeetings, DEFAULT_SPEECH_MODEL } from '../speechSelection';
import { meetingModelRows } from '../settings/modelCatalog';

/**
 * Processing · Fable's take (test build, Josh approved 18 Nov). The screen is three places
 * (OpenWhispr Cloud, On device, Your own API key) holding the tasks they run. Every task still
 * runs its own engine (processingDefault.ts); this file says which place each task is in, and
 * moves tasks between places, with Undo for the bulk moves.
 */

export type Place = 'cloud' | 'device' | 'key';
export type CustomServerSource = `custom:${string}`;
export type PickerSource = KeyProviderId | 'custom';
/** A key's source: one of the providers, `'custom'` in the picker, or `custom:<endpoint>` once saved. */
export type Source = PickerSource | CustomServerSource;
/**
 * `skipped`: the task runs nowhere yet. Its chip stays in the Cloud card, which is what saving it
 * there would pick, tagged Skipped and left out of that card's count.
 */
export type Placement = {
  place: Place;
  source?: Source;
  modelId?: string;
  reasoningEffort?: ReasoningEffortLevel;
  skipped?: true;
};

export const TASK_TITLE = {
  dictation: 'dictation',
  upload: 'audioUploads',
  cleanup: 'textCleanup',
  notes: 'noteFormatting',
  agent: 'assistant',
  meeting: 'meetings',
} as const;

/**
 * The Provider field's list (picker B, Josh 3 Dec): one card with the speech keys first, from the
 * ones that run the most tasks to the fewest, then text-only OpenRouter, then the custom server on
 * its own card.
 */
export const SOURCE_LIST: { providers: KeyProviderId[]; own: 'custom' } = {
  providers: ['openai', 'gemini', 'groq', 'deepgram', 'assemblyai', 'elevenlabs', 'openrouter'],
  own: 'custom',
};

export function isCustomSource(source: string): source is 'custom' | CustomServerSource {
  return source === 'custom' || source.startsWith('custom:');
}

export function canonicalServerEndpoint(value: string): string {
  const normalized = normalizeBaseUrl(normalizeServer(value));
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return normalized.replace(/\/+$/, '');
  }
}

export function customSource(endpoint: string): CustomServerSource {
  return `custom:${canonicalServerEndpoint(endpoint)}`;
}

export function customEndpointOf(source: string): string | undefined {
  if (source.startsWith('custom:')) {
    const endpoint = canonicalServerEndpoint(source.slice('custom:'.length));
    return endpoint || undefined;
  }
  if (source === 'custom') return allKnownServers()[0]?.endpoint;
  return undefined;
}

function serverLabel(endpoint: string, allEndpoints: string[]): string {
  try {
    const parsed = new URL(endpoint);
    const sharedHost = allEndpoints.some((other) => {
      if (other === endpoint) return false;
      try {
        return new URL(other).host === parsed.host;
      } catch {
        return false;
      }
    });
    if (!sharedHost) return parsed.host;
    const suffix = parsed.pathname.replace(/\/v1$/i, '').replace(/\/+$/, '') || parsed.pathname;
    return suffix && suffix !== '/' ? `${parsed.host}${suffix}` : parsed.host;
  } catch {
    return endpoint;
  }
}

export function sourceName(source: string): string {
  if (source === 'custom') return fableT('customServer');
  if (source.startsWith('custom:')) {
    const endpoint = customEndpointOf(source);
    if (!endpoint) return fableT('customServer');
    const known = allKnownServers().map((item) => item.endpoint);
    return serverLabel(endpoint, known.includes(endpoint) ? known : [...known, endpoint]);
  }
  return KEY_PROVIDERS.find((item) => item.id === source)?.name ?? source;
}

/** A custom server transcribes and writes text with whatever models it lists; never live. */
export function sourceCanRun(source: string, task: SheetTask): boolean {
  if (isCustomSource(source)) {
    if (task === 'meeting') return false;
    const server = findCustomServer(source);
    if (!server) return false;
    return task === 'dictation' || task === 'upload'
      ? server.speechModels.length > 0
      : server.textModels.length > 0;
  }
  return providerCanRun(source, task);
}

/**
 * The tasks a provider can run, in task order (6 OpenAI, 5 Gemini/Groq, 3 Deepgram/AssemblyAI/
 * OpenRouter, 2 ElevenLabs).
 */
export function sourceTasks(source: Source): SheetTask[] {
  return SHEET_TASKS.filter((task) => sourceCanRun(source, task));
}

/** Where a task runs now. Meetings default to Cloud; an unset key task counts as Cloud. */
export function placementOf(
  config: UserConfig | null,
  task: SheetTask,
  activeMode: ProcessingMode,
  cloudAccess: CloudAccess,
): Placement {
  if (task === 'meeting') {
    const key = meetingKey();
    if (key) return { place: 'key', source: key.providerId, modelId: key.modelId };
    return { place: config?.inference?.meeting?.mode === 'local' ? 'device' : 'cloud' };
  }
  const selection = effectiveSelection(config, task, activeMode, cloudAccess);
  if (cleanupSkipped(config, task, activeMode, cloudAccess))
    return { place: 'cloud', skipped: true };
  if (selection.mode === 'local') return { place: 'device' };
  if (selection.mode === 'providers' && selection.providerId) {
    const effort = scopedReasoningEffort(
      task,
      selection.providerId,
      selection.modelId,
      selection.reasoningEffort,
    );
    const source: Source =
      selection.providerId === 'custom'
        ? selection.endpoint
          ? customSource(selection.endpoint)
          : 'custom'
        : (selection.providerId as Source);
    return {
      place: 'key',
      source,
      modelId: selection.modelId,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }
  return { place: 'cloud' };
}

/**
 * Text cleanup with nothing saved under a key Default waits for a provider: words transcribed
 * with a key or a custom server aren't cleaned (inferenceRoutingCore). Under any other Default it
 * runs on OpenWhispr Cloud, as its chip shows (I-65-5, Josh 8 Dec).
 */
function cleanupSkipped(
  config: UserConfig | null,
  task: SheetTask,
  activeMode: ProcessingMode,
  cloudAccess: CloudAccess,
): boolean {
  if (task !== 'cleanup' || activeMode !== 'providers' || config?.inference?.cleanup) return false;
  return (['dictation', 'upload'] as const).some(
    (speech) => effectiveSelection(config, speech, activeMode, cloudAccess).mode === 'providers',
  );
}

/**
 * Settings' Processing row: one place names it, one key names its source, different keys read
 * Your own API key, and anything else is Mixed. Text cleanup counts only while it is switched on.
 */
export function processingSummary(
  t: SettingsT,
  config: UserConfig | null,
  activeMode: ProcessingMode,
  cloudAccess: CloudAccess,
): { label: string; icon: LucideIconName } {
  const placements = SHEET_TASKS.filter(
    (task) => task !== 'cleanup' || (config?.cleanupEnabled ?? true),
  )
    .map((task) => placementOf(config, task, activeMode, cloudAccess))
    .filter(({ skipped }) => !skipped);
  const [first] = placements;
  if (placements.some(({ place }) => place !== first.place))
    return { label: t('mixed'), icon: 'Split' };
  if (first.place === 'cloud') return { label: t('cloudShort'), icon: 'Cloud' };
  if (first.place === 'device') return { label: t('thisPhone'), icon: 'Smartphone' };
  const oneSource = placements.every(({ source }) => source === first.source);
  return {
    label:
      oneSource && first.source
        ? isCustomSource(first.source)
          ? fableT('customServer')
          : sourceName(first.source)
        : t('ownKey'),
    icon: 'KeyRound',
  };
}

/** A provider model's display name ("GPT Transcribe"), else its id. */
export function modelLabel(source: string, task: SheetTask, modelId: string | undefined): string {
  if (!modelId) return '';
  const scope = task === 'meeting' || task === 'upload' ? 'dictation' : task;
  const models = getMobileProvidersForScope(scope).find((item) => item.id === source)?.models;
  const found = models?.find((model) => model.id === modelId);
  if (found) return found.name;
  // A live model is named after its batch sibling ("AssemblyAI STT 3.7 Realtime").
  const batch = models?.find((model) => `${model.id}-realtime` === modelId);
  return batch ? `${batch.name} Realtime` : modelId;
}

// --- Snapshots, for Undo -------------------------------------------------------------------

type Snapshot = {
  config: Partial<
    Pick<UserConfig, 'inference' | 'rememberedInference' | 'pinnedInference' | 'defaultMode'>
  >;
  defaults: ProcessingDefault;
  activeMode: ProcessingMode;
};

function snapshot(): Snapshot {
  const config = useConfigStore.getState().config;
  return {
    config: {
      inference: config?.inference,
      rememberedInference: config?.rememberedInference,
      pinnedInference: config?.pinnedInference,
      defaultMode: config?.defaultMode,
    },
    defaults: { ...useProcessingDefault.getState() },
    activeMode: useProcessingModeStore.getState().activeMode,
  };
}

async function restore(saved: Snapshot): Promise<void> {
  markDefault(saved.defaults);
  await useConfigStore.getState().updateConfig(saved.config as Partial<UserConfig>);
  useProcessingModeStore.getState().setActiveMode(saved.activeMode, true);
}

// --- Custom servers ------------------------------------------------------------------------

const SERVERS_KEY = 'android-fable-custom-servers';
const LEGACY_SERVER_KEY = 'android-fable-custom-server';

export type CustomServerEntry = {
  endpoint: string;
  speechModels: string[];
  textModels: string[];
};

type LegacyCustomServer = { endpoint?: string; speechModels?: string[]; textModels?: string[] };

function sanitizeServerEntries(items: unknown): CustomServerEntry[] {
  if (!Array.isArray(items)) return [];
  const byEndpoint = new Map<string, CustomServerEntry>();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const candidate = raw as LegacyCustomServer;
    const endpoint = canonicalServerEndpoint(candidate.endpoint ?? '');
    if (!endpoint) continue;
    byEndpoint.set(endpoint, {
      endpoint,
      speechModels: Array.isArray(candidate.speechModels)
        ? candidate.speechModels.filter((id): id is string => typeof id === 'string')
        : [],
      textModels: Array.isArray(candidate.textModels)
        ? candidate.textModels.filter((id): id is string => typeof id === 'string')
        : [],
    });
  }
  return [...byEndpoint.values()];
}

function readServers(): CustomServerEntry[] {
  try {
    const rawList = localStorage.getItem(SERVERS_KEY);
    if (rawList !== null) return sanitizeServerEntries(JSON.parse(rawList));
    const rawLegacy = localStorage.getItem(LEGACY_SERVER_KEY);
    if (rawLegacy) return sanitizeServerEntries([JSON.parse(rawLegacy)]);
  } catch {
    // Unreadable storage starts empty.
  }
  return [];
}

/** Every custom server saved on this phone, keyed by canonical address, with its listed models. */
export const useCustomServers = create<{ servers: CustomServerEntry[] }>(() => ({
  servers: readServers(),
}));

function rememberServers(servers: CustomServerEntry[]) {
  const sanitized = sanitizeServerEntries(servers);
  useCustomServers.setState({ servers: sanitized }, true);
  try {
    if (sanitized.length) localStorage.setItem(SERVERS_KEY, JSON.stringify(sanitized));
    else localStorage.removeItem(SERVERS_KEY);
    localStorage.removeItem(LEGACY_SERVER_KEY);
  } catch {
    // Kept for this run only.
  }
}

export function reloadCustomServersFromStorage() {
  useCustomServers.setState({ servers: readServers() }, true);
}

export function resetCustomServersForTests() {
  lastSources = null;
  rememberServers([]);
}

function allKnownServers(
  stored: CustomServerEntry[] = useCustomServers.getState().servers,
  config: UserConfig | null = useConfigStore.getState().config,
): CustomServerEntry[] {
  const byEndpoint = new Map<string, CustomServerEntry>();
  for (const server of stored) {
    const endpoint = canonicalServerEndpoint(server.endpoint);
    if (!endpoint) continue;
    byEndpoint.set(endpoint, {
      endpoint,
      speechModels: [...server.speechModels],
      textModels: [...server.textModels],
    });
  }
  const inference = config?.inference;
  if (inference) {
    for (const task of SHEET_TASKS) {
      if (task === 'meeting') continue;
      const selection = inference[task];
      if (
        selection?.mode !== 'providers' ||
        selection.providerId !== 'custom' ||
        !selection.endpoint
      )
        continue;
      const endpoint = canonicalServerEndpoint(selection.endpoint);
      if (!endpoint) continue;
      const entry = byEndpoint.get(endpoint) ?? {
        endpoint,
        speechModels: [],
        textModels: [],
      };
      if (selection.modelId) {
        const list =
          task === 'dictation' || task === 'upload' ? entry.speechModels : entry.textModels;
        if (!list.includes(selection.modelId)) list.push(selection.modelId);
      }
      byEndpoint.set(endpoint, entry);
    }
  }
  return [...byEndpoint.values()];
}

function findCustomServer(source: string): CustomServerEntry | undefined {
  const endpoint = customEndpointOf(source);
  if (!endpoint) return undefined;
  return allKnownServers().find((item) => item.endpoint === endpoint);
}

/** "http://192.168.1.4:11434" with a scheme added when it was left off. */
export function normalizeServer(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

const SPEECH_MODEL = /whisper|transcri|parakeet|speech|asr|stt|canary|moonshine|voxtral|nova/i;
/** faster-whisper's own size names, which some servers list as is ("large-v3", "distil-small.en"). */
const WHISPER_SIZE = /^(distil-)?(tiny|base|small|medium|large|turbo)(-v\d)?(-turbo)?(\.en)?$/i;
/** Models that neither transcribe nor write text: voices, embeddings, voice detection. */
const NEITHER =
  /embed|kokoro|piper|silero|wespeaker|pyannote|rerank|(^|[^a-z])(tts|vad)([^a-z]|$)/i;
/** What a server that says what its models do (Speaches) calls a transcription model. */
const SPEECH_TASK = 'automatic-speech-recognition';
/** OpenAI's speech model name, which most OpenAI-compatible speech servers answer to. */
export const DEFAULT_SERVER_SPEECH_MODEL = 'whisper-1';

type ListedModel = string | { id: string; task?: string };
/**
 * A server's models, split into the ones that transcribe and the ones that write text. A model
 * whose server says what it does (`task`) goes by that; any other goes by its name.
 */
export function splitModels(models: ListedModel[]): { speech: string[]; text: string[] } {
  const speech: string[] = [];
  const text: string[] = [];
  for (const model of models) {
    const { id, task } = typeof model === 'string' ? { id: model, task: undefined } : model;
    if (task) {
      if (task === SPEECH_TASK) speech.push(id);
      // text-to-speech, speaker-embedding, voice-activity-detection, speaker-diarization…
      else if (!/speech|speaker|voice|embed|diariz/i.test(task) && !NEITHER.test(id)) text.push(id);
    } else if (SPEECH_MODEL.test(id) || WHISPER_SIZE.test(id)) speech.push(id);
    else if (!NEITHER.test(id)) text.push(id);
  }
  return { speech, text };
}

// Metro loads ProviderExecution.android.ts, which can also probe a speech server's address.
function providerExecution() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('@/services/providers/ProviderExecution') as typeof import('@/services/providers/ProviderExecution.android');
}

export type ServerCheck = KeyCheckResult & {
  speech?: string[];
  text?: string[];
  /** The base that answered: a bare address may resolve to its /v1 API. */
  endpoint?: string;
  /** Not an address this phone can use (https, or http on a local network). */
  invalidAddress?: boolean;
};

/**
 * Lists the server's models, which any OpenAI-compatible server answers at /models (copied from
 * the v1 test build): an answer is a working server and key, 401/403 a refused key, anything
 * else an address that couldn't be reached.
 */
export async function checkCustomServer(endpoint: string, apiKey?: string): Promise<ServerCheck> {
  const { discoverProviderModels, probeTranscriptionEndpoint } = providerExecution();
  const key = apiKey?.trim() || undefined;
  // The shared execution only sends a typed key on a route that names where it'd be stored, and
  // that reference is per address: the /v1 base a bare address resolves to has its own.
  const route = async (base: string, modelId: string) => {
    const credentialRef = key ? await getProviderCredentialReference('custom', base) : undefined;
    return {
      route: {
        mode: 'providers' as const,
        scope: 'cleanup' as const,
        providerId: 'custom',
        modelId,
        endpoint: base,
        ...(credentialRef ? { credentialRef } : {}),
      },
      apiKey: key,
    };
  };
  // A speech server that lists no speech model, or no models at all, can still transcribe: its
  // transcription address answers a request with no audio (desktop's check). It then runs on
  // OpenAI's speech model name.
  const transcribesAt = async (base: string) =>
    probeTranscriptionEndpoint(await route(base, DEFAULT_SERVER_SPEECH_MODEL)).catch(() => null);
  try {
    const found = await discoverProviderModels(await route(endpoint, 'check'));
    const base = found.endpoint ?? endpoint;
    const { speech, text } = splitModels(found.models);
    if (!speech.length && (await transcribesAt(base)))
      return {
        state: 'connected',
        speech: [DEFAULT_SERVER_SPEECH_MODEL, ...text],
        text,
        endpoint: base,
      };
    return { state: 'connected', speech, text, endpoint: base };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'INVALID_CREDENTIAL') return { state: 'failed', reason: 'rejected' };
    if (
      code === 'ENDPOINT_INVALID' ||
      code === 'PROVIDER_HTTPS_REQUIRED' ||
      (error as Error).message === 'Invalid provider endpoint'
    )
      return { state: 'failed', reason: 'status', invalidAddress: true };
    const base = await transcribesAt(endpoint);
    if (base)
      return {
        state: 'connected',
        speech: [DEFAULT_SERVER_SPEECH_MODEL],
        text: [],
        endpoint: base,
      };
    return { state: 'failed', reason: 'network' };
  }
}

/** Checks a server half a second after the address or key last changed; `run` checks at once. */
export function useServerCheck(endpoint: string, apiKey: string) {
  const [result, setResult] = useState<(ServerCheck & { for: string }) | null>(null);
  const [checking, setChecking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const revision = useRef(0);
  const address = normalizeServer(endpoint);
  useEffect(() => {
    const mine = ++revision.current;
    setResult(null);
    setChecking(false);
    if (!address) return;
    const timer = setTimeout(
      () => {
        setChecking(true);
        void checkCustomServer(address, apiKey).then((next) => {
          if (revision.current !== mine) return;
          setChecking(false);
          setResult({ ...next, for: `${address}|${apiKey}` });
        });
      },
      attempt ? 0 : KEY_CHECK_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [address, apiKey, attempt]);
  // An answer only counts for the address and key it was for: typing never reads as checked.
  const current = result?.for === `${address}|${apiKey}` ? result : null;
  return {
    state: current ? current.state : checking ? ('checking' as const) : ('idle' as const),
    result: current,
    run: () => setAttempt((count) => count + 1),
  };
}

async function customCredentialRef(endpoint: string): Promise<string | null> {
  return getProviderCredentialReference('custom', endpoint).catch(() => null);
}

async function serverKey(endpoint: string): Promise<string> {
  const reference = await customCredentialRef(endpoint);
  if (!reference) return '';
  const credential = await getProviderCredential(reference).catch(() => null);
  return credential?.apiKey ?? '';
}

async function syncCustomServerCredentialRef(
  endpoint: string,
  credentialRef: string | undefined,
): Promise<void> {
  const { config, updateConfig } = useConfigStore.getState();
  if (!config?.inference && !config?.rememberedInference) return;
  let changed = false;
  const nextInference: NonNullable<UserConfig['inference']> = { ...config.inference };
  for (const task of SHEET_TASKS) {
    if (task === 'meeting') continue;
    const selection = nextInference[task];
    if (
      selection?.mode !== 'providers' ||
      selection.providerId !== 'custom' ||
      canonicalServerEndpoint(selection.endpoint ?? '') !== endpoint
    )
      continue;
    if (selection.credentialRef === credentialRef) continue;
    const updated: InferenceSelection = { ...selection };
    if (credentialRef) updated.credentialRef = credentialRef;
    else delete updated.credentialRef;
    nextInference[task] = updated;
    changed = true;
  }
  const nextRemembered: NonNullable<UserConfig['rememberedInference']> = {
    ...config.rememberedInference,
  };
  for (const task of SHEET_TASKS) {
    if (task === 'meeting') continue;
    const remembered = nextRemembered[task]?.custom;
    if (
      remembered?.mode !== 'providers' ||
      remembered.providerId !== 'custom' ||
      canonicalServerEndpoint(remembered.endpoint ?? '') !== endpoint
    )
      continue;
    if (remembered.credentialRef === credentialRef) continue;
    const updated: InferenceSelection = { ...remembered };
    if (credentialRef) updated.credentialRef = credentialRef;
    else delete updated.credentialRef;
    nextRemembered[task] = { ...nextRemembered[task], custom: updated };
    changed = true;
  }
  if (changed)
    await updateConfig({
      ...(config.inference ? { inference: nextInference } : {}),
      ...(config.rememberedInference ? { rememberedInference: nextRemembered } : {}),
    });
}

async function saveCustomServer(server: CustomServerEntry, apiKey: string): Promise<void> {
  const endpoint = canonicalServerEndpoint(server.endpoint);
  if (!endpoint) return;
  const reference = await getProviderCredentialReference('custom', endpoint);
  const trimmedKey = apiKey.trim();
  if (trimmedKey) await setProviderCredential(reference, { apiKey: trimmedKey });
  else await removeProviderCredential(reference).catch(() => undefined);
  await syncCustomServerCredentialRef(endpoint, trimmedKey ? reference : undefined);
  const current = useCustomServers.getState().servers;
  const nextEntry: CustomServerEntry = {
    endpoint,
    speechModels: server.speechModels,
    textModels: server.textModels,
  };
  const existingIndex = current.findIndex((item) => item.endpoint === endpoint);
  const next =
    existingIndex >= 0
      ? current.map((item, idx) => (idx === existingIndex ? nextEntry : item))
      : [...current, nextEntry];
  rememberServers(next);
}

async function customSelection(endpoint: string, modelId: string): Promise<InferenceSelection> {
  if (!endpoint) throw new Error('No custom server saved');
  const reference = await customCredentialRef(endpoint);
  const status = reference ? await getProviderCredentialStatus(reference).catch(() => null) : null;
  return {
    mode: 'providers',
    providerId: 'custom',
    modelId,
    endpoint,
    ...(reference && status?.isConfigured ? { credentialRef: reference } : {}),
  };
}

/** The models a source offers for a task, for the task sheet's model list. */
export function sourceModels(source: Source, task: SheetTask): string[] {
  if (task === 'meeting') return isLiveProvider(source) ? [LIVE_MODEL[source]] : [];
  if (isCustomSource(source)) {
    const server = findCustomServer(source);
    if (!server) return [];
    return task === 'dictation' || task === 'upload' ? server.speechModels : server.textModels;
  }
  return providerModels(source, task);
}

// --- Saved keys ----------------------------------------------------------------------------

export type SavedSource = { source: Source; tail: string };

/** The saved keys (and custom servers), each with its last four characters, kept current. */
// The last read, so the key card shows at once when Processing opens again (the reads take a
// moment: each key is decrypted).
let lastSources: SavedSource[] | null = null;

export function useSavedSources(): SavedSource[] | null {
  const [saved, setSaved] = useState<SavedSource[] | null>(lastSources);
  const servers = useCustomServers((s) => s.servers);
  const inference = useConfigStore((s) => s.config?.inference);
  useEffect(() => {
    let live = true;
    let seq = 0;
    const read = async () => {
      const mine = ++seq;
      const keys = await Promise.all(
        KEY_PROVIDERS.map(async ({ id }) => {
          const key = await savedKey(id).catch(() => null);
          return key ? { source: id as Source, tail: key.trim().slice(-4) } : null;
        }),
      );
      const knownServers = allKnownServers(servers, useConfigStore.getState().config);
      // A custom server counts as saved even with no key: some servers take none.
      const customRows = await Promise.all(
        knownServers.map(async ({ endpoint }) => ({
          source: customSource(endpoint) as Source,
          tail: (await serverKey(endpoint)).slice(-4),
        })),
      );
      if (!live || mine !== seq) return;
      lastSources = [...keys.filter((item): item is SavedSource => !!item), ...customRows];
      setSaved(lastSources);
    };
    void read();
    const unsubscribe = subscribeProviderCredentialChanges(() => void read());
    return () => {
      live = false;
      unsubscribe();
    };
  }, [servers, inference]);
  return saved;
}

/** The saved key of a source ('' for a custom server that takes none). */
export async function readSourceKey(source: Source): Promise<string> {
  if (isCustomSource(source)) {
    const endpoint = customEndpointOf(source);
    return endpoint ? serverKey(endpoint) : '';
  }
  return (await savedKey(source).catch(() => null)) ?? '';
}

// --- Moving tasks --------------------------------------------------------------------------

/** One task onto a saved key, on the given model or the source's starting one. */
export async function runOnSource(source: Source, task: SheetTask, modelId?: string) {
  if (isCustomSource(source)) {
    const server = findCustomServer(source);
    if (!server) return;
    const models =
      task === 'dictation' || task === 'upload' ? server.speechModels : server.textModels;
    const model = modelId ?? models[0];
    if (!model) return;
    await setTask(task, await customSelection(server.endpoint, model));
    return;
  }
  await runTaskOnKey(source, task, modelId);
}

/** Saves a BYOK reasoning level (`null` = Auto) for Text cleanup or Assistant, leaving the other task alone. */
export async function setTaskReasoningEffort(
  source: Source,
  task: ReasoningTaskScope,
  modelId: string | undefined,
  effort: ReasoningEffortLevel | null,
): Promise<void> {
  if (isCustomSource(source)) return;
  await runTaskOnKey(source, task, modelId, effort);
}

/** Every task a key's source can run moves onto it. */
async function everythingOnSource(source: Source): Promise<SheetTask[]> {
  const tasks = sourceTasks(source);
  if (isCustomSource(source)) {
    for (const task of tasks) await runOnSource(source, task);
    markDefault({ mode: 'providers', providerId: 'custom' as KeyProviderId });
  } else await applyDefault({ mode: 'providers', providerId: source });
  return tasks;
}

/** "Use for everything" on Cloud: every task moves there. Returns the Undo. */
export async function everythingOnCloud(): Promise<() => Promise<void>> {
  const saved = snapshot();
  await applyDefault({ mode: 'openwhispr' });
  return () => restore(saved);
}

// --- On device, with downloads -------------------------------------------------------------

/**
 * `meeting`: the Meeting recording model, a speech model that can transcribe meetings, apart
 * from dictation's. Meeting speakers downloads by itself (liveSpeakers/speakerModel.ts).
 */
export type PhoneKind = 'speech' | 'cleanup' | 'text' | 'meeting';
export function kindOf(task: SheetTask): PhoneKind {
  if (task === 'meeting') return 'meeting';
  if (task === 'cleanup') return 'cleanup';
  return task === 'dictation' || task === 'upload' ? 'speech' : 'text';
}
export function phoneModelOf(config: UserConfig | null, kind: PhoneKind): AndroidModelId {
  if (kind === 'speech') return config?.androidSpeechModel ?? DEFAULT_SPEECH_MODEL;
  if (kind === 'cleanup') return selectedCleanupModel(config);
  if (kind === 'text') return selectedTextModelFor(config);
  // The dictation model when it can do meetings, else the catalog's first meeting model.
  const dictation = config?.androidSpeechModel ?? DEFAULT_SPEECH_MODEL;
  return canTranscribeMeetings(dictation)
    ? dictation
    : (meetingModelRows()[0]?.id ?? 'parakeet-v3');
}

type Job = { id: AndroidModelId; tasks: SheetTask[] };
/**
 * Models downloading for tasks waiting to move on device, one at a time. Each task moves as its
 * model lands; until then it stays where it was (D2).
 */
export const usePhoneQueue = create<{ jobs: Job[]; doneBytes: number; totalBytes: number }>(() => ({
  jobs: [],
  doneBytes: 0,
  totalBytes: 0,
}));
let running = false;
/** Set by "Use for everything" on device: once every model has landed, it says so, with Undo. */
let finishedUndo: (() => Promise<void>) | null = null;

async function moveOnDevice(tasks: SheetTask[]) {
  for (const task of tasks) await setTask(task, { mode: 'local' });
}

async function runQueue() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const job = usePhoneQueue.getState().jobs[0];
      if (!job) break;
      let landed = false;
      try {
        // Another screen may already be downloading it: wait for that one instead.
        if (useModelDownloads.getState().progress[job.id] !== undefined)
          await new Promise<void>((resolve) => {
            const unsubscribe = useModelDownloads.subscribe((state) => {
              if (state.progress[job.id] === undefined) {
                unsubscribe();
                resolve();
              }
            });
          });
        else await downloadAndroidModel(job.id);
        landed = await modelReady(job.id).catch(() => false);
      } catch (error) {
        if ((error as Error).message !== i18n.t('downloadCancelled'))
          Alert.alert(settingsT('downloadProblem'), (error as Error).message, [
            { text: settingsT('ok') },
          ]);
        else {
          // Cancelled: the unfinished model's files go too, so no space is held for it.
          await removeAndroidModel(job.id).catch(() => undefined);
          // Cancelled from its ring (the queue still holds it): say so. Cancel and Undo say it
          // themselves, or need not.
          if (usePhoneQueue.getState().jobs[0]?.id === job.id)
            showToast(settingsT('downloadCancelled'), 'neutral');
        }
      }
      // The job may have been cancelled (Undo) while it downloaded.
      const current = usePhoneQueue.getState().jobs[0];
      if (!current || current.id !== job.id) continue;
      if (landed) await moveOnDevice(current.tasks).catch(() => undefined);
      usePhoneQueue.setState((state) => ({
        jobs: state.jobs.slice(1),
        doneBytes: state.doneBytes + modelBytes(job.id),
      }));
    }
  } finally {
    running = false;
    usePhoneQueue.setState({ jobs: [], doneBytes: 0, totalBytes: 0 });
    const undo = finishedUndo;
    finishedUndo = null;
    // D3: everything is on the phone now (a failed or cancelled download leaves no toast).
    const config = useConfigStore.getState().config;
    if (undo && SHEET_TASKS.every((task) => config?.inference?.[task]?.mode === 'local'))
      showToast(fableT('everythingDevice'), 'success', {
        label: settingsT('undo'),
        onPress: () => void undo().catch(() => undefined),
        onClose: () => undefined,
      });
  }
}

/**
 * Moves tasks on device: the ones whose model is on the phone move now, the rest queue their
 * model's download and move when it lands. A task already queued is queued once.
 */
export async function moveTasksOnDevice(tasks: SheetTask[]): Promise<void> {
  const config = useConfigStore.getState().config;
  const now: SheetTask[] = [];
  const later = new Map<AndroidModelId, SheetTask[]>();
  for (const task of tasks) {
    const id = phoneModelOf(config, kindOf(task));
    if (await modelReady(id).catch(() => false)) now.push(task);
    else later.set(id, [...(later.get(id) ?? []), task]);
  }
  await moveOnDevice(now);
  if (!later.size) return;
  usePhoneQueue.setState((state) => {
    const jobs = [...state.jobs];
    let added = 0;
    for (const [id, waiting] of later) {
      const existing = jobs.find((job) => job.id === id);
      if (existing) existing.tasks = [...new Set([...existing.tasks, ...waiting])];
      else {
        jobs.push({ id, tasks: waiting });
        added += modelBytes(id);
      }
    }
    return { jobs, totalBytes: state.totalBytes + added };
  });
  void runQueue();
}

/** A task picked somewhere else stops waiting for its model (the download carries on). */
export function stopWaiting(task: SheetTask) {
  usePhoneQueue.setState((state) => ({
    jobs: state.jobs.map((job) => ({ ...job, tasks: job.tasks.filter((item) => item !== task) })),
  }));
}

/** Undo for a move on device: queued tasks stop waiting, and the download in flight stops. */
function cancelQueue() {
  const first = usePhoneQueue.getState().jobs[0];
  usePhoneQueue.setState({ jobs: [], doneBytes: 0, totalBytes: 0 });
  if (first) void cancelAndroidDownload(first.id);
}

/**
 * Cancel on the On device card's progress line: every queued download stops and its files
 * go. Models that landed stay, tasks that moved stay on device, and tasks still waiting stay
 * where they were.
 */
export function cancelPhoneDownloads() {
  finishedUndo = null;
  cancelQueue();
}

/** The models "Use for everything" on device still has to download (D1). */
export async function missingForEverything(): Promise<AndroidModelId[]> {
  const config = useConfigStore.getState().config;
  const ids = [
    ...new Set(
      (['speech', 'cleanup', 'text', 'meeting'] as const).map((kind) => phoneModelOf(config, kind)),
    ),
  ];
  const ready = await Promise.all(ids.map((id) => modelReady(id).catch(() => false)));
  return ids.filter((_, index) => !ready[index]);
}

/** "Use for everything" on device. Returns the Undo. */
export async function everythingOnDevice(): Promise<() => Promise<void>> {
  const saved = snapshot();
  markDefault({ mode: 'local' });
  const undo = async () => {
    finishedUndo = null;
    cancelQueue();
    await restore(saved);
  };
  finishedUndo = undo;
  await moveTasksOnDevice([...SHEET_TASKS]);
  // Nothing had to download: the queue never ran, so nothing else will say it's done.
  if (!usePhoneQueue.getState().jobs.length) finishedUndo = null;
  return undo;
}

// --- Adding and removing keys --------------------------------------------------------------

/**
 * Saves a checked key (or custom server) and, when asked, runs every task it can on it. Returns
 * the tasks it now runs and the Undo, which puts back the key it replaced, if any.
 */
export async function addSource(
  source: Source,
  apiKey: string,
  useForAll: boolean,
  server?: { endpoint: string; speech: string[]; text: string[] },
): Promise<{ tasks: SheetTask[]; undo: () => Promise<void> }> {
  const saved = snapshot();
  if (isCustomSource(source) && server) {
    const endpoint = canonicalServerEndpoint(server.endpoint);
    const target = customSource(endpoint);
    const previousServers = allKnownServers().map((item) => ({ ...item }));
    const previousKey = await serverKey(endpoint);
    await saveCustomServer(
      { endpoint, speechModels: server.speech, textModels: server.text },
      apiKey,
    );
    const tasks = useForAll ? await everythingOnSource(target) : [];
    return {
      tasks,
      undo: async () => {
        const reference = await customCredentialRef(endpoint);
        if (reference) {
          if (previousKey) await setProviderCredential(reference, { apiKey: previousKey });
          else await removeProviderCredential(reference).catch(() => undefined);
        }
        rememberServers(previousServers);
        await restore(saved);
      },
    };
  }
  const previousKey = await readSourceKey(source);
  await saveKey(source as KeyProviderId, apiKey);
  const tasks = useForAll ? await everythingOnSource(source) : [];
  return {
    tasks,
    undo: async () => {
      if (previousKey) await saveKey(source as KeyProviderId, previousKey);
      else await removeProviderCredential(await getProviderCredentialReference(source));
      await restore(saved);
    },
  };
}

/** Replaces a saved key with a new one that passed its check; its tasks stay on it. */
export async function changeSourceKey(source: Source, apiKey: string): Promise<void> {
  if (isCustomSource(source)) {
    const server = findCustomServer(source);
    if (server) await saveCustomServer(server, apiKey);
    return;
  }
  await saveKey(source, apiKey);
}

/** The tasks a source runs now, in task order. */
export function tasksOn(
  source: Source,
  config: UserConfig | null,
  activeMode: ProcessingMode,
  cloudAccess: CloudAccess,
): SheetTask[] {
  return SHEET_TASKS.filter((task) => {
    const placement = placementOf(config, task, activeMode, cloudAccess);
    return placement.place === 'key' && placement.source === source;
  });
}

/**
 * Removes a key. Its tasks move to Cloud, or On device when signed out (7D). Returns the Undo,
 * which saves the key again and puts every task back.
 */
export async function removeSource(
  source: Source,
  signedIn: boolean,
  cloudAccess: CloudAccess,
): Promise<() => Promise<void>> {
  const saved = snapshot();
  const previousServers = allKnownServers().map((item) => ({ ...item }));
  const endpoint = isCustomSource(source) ? customEndpointOf(source) : undefined;
  const key = await readSourceKey(source);
  const config = useConfigStore.getState().config;
  const tasks = tasksOn(source, config, useProcessingModeStore.getState().activeMode, cloudAccess);
  if (signedIn) for (const task of tasks) await setTask(task, { mode: 'openwhispr' });
  else await moveTasksOnDevice(tasks);
  if (isCustomSource(source)) {
    const reference = endpoint ? await customCredentialRef(endpoint) : null;
    if (reference) await removeProviderCredential(reference).catch(() => undefined);
    rememberServers(previousServers.filter((item) => item.endpoint !== endpoint));
  } else {
    await removeProviderCredential(await getProviderCredentialReference(source));
  }
  const afterConfig = useConfigStore.getState().config;
  const anyKeyRemaining = SHEET_TASKS.some(
    (task) =>
      placementOf(afterConfig, task, useProcessingModeStore.getState().activeMode, cloudAccess)
        .place === 'key',
  );
  const currentDefault = useProcessingDefault.getState();
  if (
    (!anyKeyRemaining && currentDefault.mode === 'providers') ||
    (!isCustomSource(source) && currentDefault.providerId === source)
  )
    markDefault({ mode: signedIn ? 'openwhispr' : 'local' });
  return async () => {
    if (isCustomSource(source)) {
      if (endpoint && key) {
        const reference = await customCredentialRef(endpoint);
        if (reference) await setProviderCredential(reference, { apiKey: key });
      }
      rememberServers(previousServers);
    } else if (key) await saveKey(source, key);
    await restore(saved);
  };
}
