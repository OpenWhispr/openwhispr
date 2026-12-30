import { api } from '@/lib/apiClient';

export interface RemoteTranscription {
  id: string;
  client_transcription_id: string | null;
  text: string;
  raw_text: string | null;
  word_count: number;
  source: string;
  provider: string | null;
  model: string | null;
  language: string | null;
  audio_duration_ms: number | null;
  status: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TranscriptionPushInput {
  client_transcription_id: string;
  text: string;
  raw_text?: string | null;
  provider?: string | null;
  model?: string | null;
  language?: string | null;
  audio_duration_ms?: number | null;
  status?: string;
  created_at?: string;
}

export async function fetchTranscriptions(options: {
  limit?: number;
  before?: string;
  since?: string;
}): Promise<RemoteTranscription[]> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.before) params.set('before', options.before);
  if (options.since) params.set('since', options.since);
  const query = params.toString();
  const res = await api.get<{ transcriptions?: RemoteTranscription[] }>(
    `/api/transcriptions/list${query ? `?${query}` : ''}`,
  );
  return res.transcriptions ?? [];
}

export async function batchCreateTranscriptions(
  transcriptions: TranscriptionPushInput[],
): Promise<RemoteTranscription[]> {
  const res = await api.post<{ created?: RemoteTranscription[] }>(
    '/api/transcriptions/batch-create',
    { transcriptions },
  );
  return res.created ?? [];
}

export async function batchDeleteTranscriptions(ids: string[]): Promise<string[]> {
  const res = await api.post<{ deleted?: string[] }>('/api/transcriptions/batch-delete', { ids });
  return res.deleted ?? [];
}
