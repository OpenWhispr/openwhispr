import catalog from '@/config/providerCatalog.json';
import { isSecureHttpEndpoint, normalizeBaseUrl } from '@/android/shared/lib/providerEndpoints';
import { scopedReasoningEffort } from './reasoningLevels';

export type InferenceScope =
  | 'dictation'
  | 'upload'
  | 'meeting'
  | 'cleanup'
  | 'notes'
  | 'noteChat'
  | 'agent';
export type InferenceMode = 'openwhispr' | 'local' | 'providers';
export interface InferenceSelection {
  mode: InferenceMode;
  providerId?: string;
  modelId?: string;
  endpoint?: string;
  credentialRef?: string;
  reasoningEffort?: string;
}
export interface ProviderModel {
  id: string;
  name: string;
  // Superseded: offered only while it is the selection, so a saved one keeps working.
  legacy?: boolean;
  /** Live WebSocket dictation only; hidden from whole-file uploads. */
  streaming?: boolean;
}
export interface ProviderDefinition {
  id: string;
  name: string;
  endpoint: string;
  models: readonly ProviderModel[];
}
export interface ScopePolicy {
  allowedModes: readonly string[];
  allowedByokProviders: readonly string[];
}
export type InferencePolicy =
  | { status: 'unmanaged' }
  | { status: 'pending' }
  | { status: 'managed'; transcription: ScopePolicy; llm: ScopePolicy; agentEnabled?: boolean };
export type InferenceRoute =
  | { mode: 'openwhispr' | 'local'; scope: InferenceScope }
  | {
      mode: 'providers';
      scope: InferenceScope;
      providerId: string;
      modelId: string;
      endpoint: string;
      credentialRef?: string;
      reasoningEffort?: string;
    };
export type RouteErrorCode =
  | 'PRIVATE_CONTENT'
  | 'POLICY_UNRESOLVED'
  | 'POLICY_BLOCKED'
  | 'PROVIDER_UNSUPPORTED'
  | 'MODEL_UNSUPPORTED'
  | 'MODEL_REQUIRED'
  | 'CREDENTIAL_REQUIRED'
  | 'ENDPOINT_INVALID';
export type RouteResolution =
  | { ok: true; route: InferenceRoute }
  | { ok: false; code: RouteErrorCode };

export type MobileInferenceScope = Exclude<InferenceScope, 'meeting'>;

// The iOS-first release ships the single OpenAI-compatible transport. Other
// providers need their own adapters and device verification first.
export const MOBILE_PROVIDER_IDS: readonly string[] = ['openai', 'groq', 'openrouter', 'custom'];

/** What a platform transcription client gets for one recording or file. */
export interface PlatformTranscriptionInput {
  apiKey: string;
  modelId: string;
  audioUri: string;
  mimeType?: string;
  language?: string;
  /** Dictionary hints, as the OpenAI-compatible prompt carries them. */
  prompt?: string;
  /** A saved meeting: ask for who spoke when, where the provider can tell (`turns`). */
  speakerTurns?: boolean;
  signal?: AbortSignal;
}

/** One speaker's stretch of a transcribed file, on the file's clock. */
export interface SpeakerTurn {
  text: string;
  startMs: number;
  endMs: number;
  /** The provider's own speaker ("0", "A"…). */
  speaker: string;
}

export interface PlatformTranscription {
  text: string;
  duration: number;
  /** Only when `speakerTurns` was asked for and the provider labelled every stretch. */
  turns?: SpeakerTurn[];
}

/**
 * A transcription provider with its own client rather than the OpenAI-compatible one (Android
 * adds Deepgram, AssemblyAI and Gemini). Nothing is registered on iOS, so its providers are unchanged.
 */
export interface PlatformTranscriptionProvider extends ProviderDefinition {
  /** A lower size limit than the usual 25 MB, for a provider that takes the audio inline. */
  maxAudioBytes?: number;
  transcribe(input: PlatformTranscriptionInput): Promise<PlatformTranscription>;
}

/** What a platform text client gets for one request: the conversation ends with the user's text. */
export interface PlatformTextInput {
  apiKey: string;
  modelId: string;
  scope: InferenceScope;
  systemPrompt: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  reasoningEffort?: string;
  signal?: AbortSignal;
}

/** A text provider with its own client rather than the OpenAI-compatible one (Android adds Gemini). */
export interface PlatformTextProvider extends ProviderDefinition {
  complete(input: PlatformTextInput): Promise<string>;
}

const platformTranscription = new Map<string, PlatformTranscriptionProvider>();
const platformText = new Map<string, PlatformTextProvider>();

export function registerTextProvider(provider: PlatformTextProvider): void {
  platformText.set(provider.id, provider);
}

export function platformTextProvider(
  providerId: string | undefined,
): PlatformTextProvider | undefined {
  return providerId ? platformText.get(providerId) : undefined;
}

export function registerTranscriptionProvider(provider: PlatformTranscriptionProvider): void {
  platformTranscription.set(provider.id, provider);
}

export function platformTranscriptionProvider(
  providerId: string | undefined,
): PlatformTranscriptionProvider | undefined {
  return providerId ? platformTranscription.get(providerId) : undefined;
}

export function isMobileProviderId(providerId: string | undefined): boolean {
  return (
    MOBILE_PROVIDER_IDS.includes(providerId ?? '') ||
    platformTranscription.has(providerId ?? '') ||
    platformText.has(providerId ?? '')
  );
}

const TEXT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
};
const CUSTOM_PROVIDER: ProviderDefinition = {
  id: 'custom',
  name: 'Custom',
  endpoint: '',
  models: [],
};

export function isTranscriptionScope(scope: InferenceScope): boolean {
  return scope === 'dictation' || scope === 'upload' || scope === 'meeting';
}

export function getMobileProvidersForScope(scope: InferenceScope): ProviderDefinition[] {
  // Live meetings stream audio, which the batch protocol does not cover.
  if (scope === 'meeting') return [];
  if (!isTranscriptionScope(scope)) {
    return [
      ...catalog.cloudProviders.map((provider) => ({
        ...provider,
        endpoint: TEXT_ENDPOINTS[provider.id],
      })),
      ...platformText.values(),
      {
        id: 'openrouter',
        name: 'OpenRouter',
        endpoint: 'https://openrouter.ai/api/v1',
        models: [],
      },
      CUSTOM_PROVIDER,
    ];
  }
  const modelsForScope = (models: readonly ProviderModel[]) =>
    scope === 'upload' ? models.filter((model) => !model.streaming) : models;
  return [
    ...catalog.transcriptionProviders.map((provider) => ({
      id: provider.id,
      name: provider.name,
      endpoint: provider.baseUrl,
      models: modelsForScope(provider.models),
    })),
    ...[...platformTranscription.values()].map((provider) =>
      scope === 'upload' ? { ...provider, models: modelsForScope(provider.models) } : provider,
    ),
    CUSTOM_PROVIDER,
  ];
}

// Catalog model lists are ordered best-first.
export function defaultModelId(provider: ProviderDefinition | undefined): string {
  return provider?.models[0]?.id ?? '';
}

// Names a provider the way the settings screens do.
export function providerDisplayName(providerId: string): string {
  if (providerId === 'custom') return 'Custom server';
  return (
    getMobileProvidersForScope('cleanup').find((provider) => provider.id === providerId)?.name ??
    platformTranscription.get(providerId)?.name ??
    providerId
  );
}

function isAllowedByScopePolicy(policy: ScopePolicy, selection: InferenceSelection): boolean {
  if (selection.mode !== 'providers') return policy.allowedModes.includes(selection.mode);
  const providerAllowed =
    policy.allowedModes.includes('providers') &&
    policy.allowedByokProviders.includes(selection.providerId ?? '');
  // Desktop runs a custom server as its "self-hosted" mode, which has no provider
  // allowlist, or as the "custom" provider under "providers". Either admits it.
  if (selection.providerId === 'custom')
    return providerAllowed || policy.allowedModes.includes('self-hosted');
  return providerAllowed;
}

export function resolveMobileInferenceRoute(input: {
  scope: InferenceScope;
  selection: InferenceSelection;
  privateContent?: boolean;
  policy: InferencePolicy;
}): RouteResolution {
  const { scope, selection, policy } = input;
  if (selection.mode === 'providers' && !isMobileProviderId(selection.providerId))
    return { ok: false, code: 'PROVIDER_UNSUPPORTED' };
  if (input.privateContent && selection.mode !== 'local')
    return { ok: false, code: 'PRIVATE_CONTENT' };
  if (policy.status === 'pending' && selection.mode !== 'local')
    return { ok: false, code: 'POLICY_UNRESOLVED' };
  if (policy.status === 'managed') {
    const scopedPolicy = isTranscriptionScope(scope) ? policy.transcription : policy.llm;
    if (
      !isAllowedByScopePolicy(scopedPolicy, selection) ||
      ((scope === 'agent' || scope === 'noteChat') && policy.agentEnabled === false)
    )
      return { ok: false, code: 'POLICY_BLOCKED' };
  }
  if (selection.mode !== 'providers') return { ok: true, route: { mode: selection.mode, scope } };
  const provider = getMobileProvidersForScope(scope).find(
    (candidate) => candidate.id === selection.providerId,
  );
  if (!provider) return { ok: false, code: 'PROVIDER_UNSUPPORTED' };
  const modelId = selection.modelId?.trim();
  if (!modelId) return { ok: false, code: 'MODEL_REQUIRED' };
  if (
    isTranscriptionScope(scope) &&
    provider.models.length &&
    !provider.models.some((model) => model.id === modelId)
  )
    return { ok: false, code: 'MODEL_UNSUPPORTED' };
  const endpoint = normalizeBaseUrl(
    provider.id === 'custom' ? selection.endpoint : provider.endpoint,
  );
  if (!endpoint || !isSecureHttpEndpoint(endpoint)) return { ok: false, code: 'ENDPOINT_INVALID' };
  const parsed = new URL(endpoint);
  if (
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    (provider.id === 'custom' && parsed.search)
  )
    return { ok: false, code: 'ENDPOINT_INVALID' };
  if (provider.id !== 'custom' && !selection.credentialRef)
    return { ok: false, code: 'CREDENTIAL_REQUIRED' };
  const reasoningEffort = scopedReasoningEffort(
    scope,
    provider.id,
    modelId,
    selection.reasoningEffort,
  );
  return {
    ok: true,
    route: {
      mode: 'providers',
      scope,
      providerId: provider.id,
      modelId,
      endpoint,
      ...(selection.credentialRef ? { credentialRef: selection.credentialRef } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
}
