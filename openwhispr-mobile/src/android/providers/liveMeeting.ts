import { useConfigStore } from '@/android/store/useConfigStore';
import {
  getMobileProvidersForScope,
  resolveMobileInferenceRoute,
  type InferenceRoute,
  type InferenceSelection,
} from '@/android/providers/mobileProviders';
import {
  getProviderCredential,
  getProviderCredentialReference,
} from '@/services/providers/ProviderCredentials';
import type {
  RealtimeMeetingDeps,
  WebSocketLike,
} from '@/android/transcription/createRealtimeMeetingWs';
import { assemblyAiLiveSocket, assemblyAiStreamingToken } from './assemblyai';
import { deepgramLiveSocket } from './deepgram';
import { requestJson } from './http';
import {
  MEETING_PAUSE_MS,
  MEETING_SPEECH_THRESHOLD,
} from '@/android/transcription/meetingSessionSettings';
// Deepgram and AssemblyAI take files through their own clients, registered here.
import './register';

/** The providers whose keys can transcribe a meeting while people talk. */
export const LIVE_PROVIDERS = ['openai', 'deepgram', 'assemblyai'] as const;
export type LiveProviderId = (typeof LIVE_PROVIDERS)[number];

/** The model a key runs live meetings on. */
export const LIVE_MODEL: Record<LiveProviderId, string> = {
  openai: 'gpt-4o-transcribe',
  deepgram: 'nova-3',
  assemblyai: 'assemblyai-stt-3-7-realtime',
};

// The meeting transport streams 24 kHz PCM (live-pcm-streaming's default).
const SAMPLE_RATE = 24000;

export function isLiveProvider(id: string | undefined): id is LiveProviderId {
  return LIVE_PROVIDERS.includes(id as LiveProviderId);
}

/** The key a live meeting runs on, when one is saved for meetings. */
export function meetingKey(): (InferenceSelection & { providerId: LiveProviderId }) | null {
  const selection = useConfigStore.getState().config?.inference?.meeting;
  return selection?.mode === 'providers' && isLiveProvider(selection.providerId)
    ? (selection as InferenceSelection & { providerId: LiveProviderId })
    : null;
}

/**
 * The key saved for meetings, as a route for a saved meeting recording (Try again, recovery): the
 * same provider and key, on that provider's model for whole files when the live one isn't one.
 * Null without a key, or when the provider can't transcribe a file.
 */
export async function meetingKeyFileRoute(): Promise<Extract<
  InferenceRoute,
  { mode: 'providers' }
> | null> {
  const key = meetingKey();
  if (!key) return null;
  const provider = getMobileProvidersForScope('upload').find(({ id }) => id === key.providerId);
  const modelId = provider?.models.some(({ id }) => id === key.modelId)
    ? key.modelId
    : provider?.models[0]?.id;
  if (!modelId) return null;
  const result = resolveMobileInferenceRoute({
    scope: 'upload',
    selection: {
      mode: 'providers',
      providerId: key.providerId,
      modelId,
      credentialRef: key.credentialRef ?? (await getProviderCredentialReference(key.providerId)),
    },
    // The transcription service applies the workspace policy when it sends the file.
    policy: { status: 'unmanaged' },
  });
  return result.ok && result.route.mode === 'providers' ? result.route : null;
}

async function keyFor(provider: LiveProviderId): Promise<string> {
  const credential = await getProviderCredential(await getProviderCredentialReference(provider));
  if (!credential) throw new Error(`Add your ${provider} key again in Settings → Processing.`);
  return credential.apiKey;
}

/** Mints an OpenAI Realtime client secret on the phone, set up for a meeting from the start. */
async function openAiClientSecret(apiKey: string, model: string, language?: string) {
  const { value } = (await requestJson(
    'OpenAI',
    'https://api.openai.com/v1/realtime/client_secrets',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: SAMPLE_RATE },
              transcription: { model, ...(language && language !== 'auto' ? { language } : {}) },
              // A meeting's own settings (meetingSessionSettings.ts): no noise reduction, which
              // erased the quieter voices before OpenAI heard them.
              noise_reduction: null,
              turn_detection: {
                type: 'server_vad',
                threshold: MEETING_SPEECH_THRESHOLD,
                silence_duration_ms: MEETING_PAUSE_MS,
                prefix_padding_ms: 500,
              },
            },
          },
        },
      }),
    },
  )) as { value: string };
  return value;
}

// The transport passes each leg's secret in its subprotocol; the adapters read it back from there.
const secretFrom = (protocols: string[]) =>
  protocols.find((item) => item.startsWith('openai-insecure-api-key.'))?.slice(24) ?? '';

/**
 * How a live meeting connects: with no key saved for meetings, OpenWhispr Cloud as before
 * (no deps). With one, every leg gets its secret from the user's key, and Deepgram or
 * AssemblyAI sockets stand in for OpenAI's.
 */
export function liveMeetingDeps(language?: string): RealtimeMeetingDeps {
  const selection = meetingKey();
  if (!selection) return {};
  const { providerId } = selection;
  const model = selection.modelId || LIVE_MODEL[providerId];
  if (providerId === 'openai')
    return {
      fetchClientSecret: async () => openAiClientSecret(await keyFor('openai'), model, language),
    };
  if (providerId === 'deepgram')
    return {
      fetchClientSecret: () => keyFor('deepgram'),
      wsFactory: (_url, protocols): WebSocketLike =>
        deepgramLiveSocket(secretFrom(protocols), SAMPLE_RATE, language),
    };
  return {
    fetchClientSecret: async () => assemblyAiStreamingToken(await keyFor('assemblyai')),
    wsFactory: (_url, protocols): WebSocketLike =>
      assemblyAiLiveSocket(secretFrom(protocols), SAMPLE_RATE, model),
  };
}
