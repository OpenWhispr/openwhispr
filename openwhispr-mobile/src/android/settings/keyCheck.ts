import { useEffect, useRef, useState } from 'react';
import { dlog, startTimer } from '@/android/lib/debugLog';

/** What a key check comes back with, named after desktop's ConnectionStatusIcon states. */
export type KeyCheckState = 'idle' | 'checking' | 'connected' | 'failed' | 'unverified';
export type KeyCheckReason = 'rejected' | 'status' | 'managementKey' | 'timeout' | 'network';
export type KeyCheckResult = {
  state: 'connected' | 'failed' | 'unverified';
  reason?: KeyCheckReason;
  status?: number;
};

/** Half a second after the last change, as on desktop (useConnectionAutoCheck). */
export const KEY_CHECK_DELAY_MS = 500;
/** Desktop's probe timeout; no answer by then is "couldn't check", never a refusal. */
export const KEY_CHECK_TIMEOUT_MS = 12000;

export type KeyProviderId =
  | 'openai'
  | 'groq'
  | 'gemini'
  | 'deepgram'
  | 'assemblyai'
  | 'elevenlabs'
  | 'openrouter';

/** One read-only request per provider, the same ones desktop's key check makes. */
const PROBES: Record<KeyProviderId, string> = {
  openai: 'https://api.openai.com/v1/models',
  groq: 'https://api.groq.com/openai/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
  deepgram: 'https://api.deepgram.com/v1/auth/token',
  assemblyai: 'https://api.assemblyai.com/v2/transcript?limit=1',
  // A key scoped to speech to text can fail /v1/models, so it's checked as desktop does: a
  // transcription request with a model and no audio (classifyElevenLabs; desktop's
  // testElevenLabsKey).
  elevenlabs: 'https://api.elevenlabs.io/v1/speech-to-text',
  openrouter: 'https://openrouter.ai/api/v1/key',
};

/**
 * Gemini takes x-goog-api-key, ElevenLabs xi-api-key, Deepgram "Token <key>", AssemblyAI the bare
 * key; the rest bearer.
 */
function authHeader(provider: KeyProviderId, apiKey: string): Record<string, string> {
  if (provider === 'gemini') return { 'x-goog-api-key': apiKey };
  if (provider === 'elevenlabs') return { 'xi-api-key': apiKey };
  if (provider === 'deepgram') return { Authorization: `Token ${apiKey}` };
  if (provider === 'assemblyai') return { Authorization: apiKey };
  return { Authorization: `Bearer ${apiKey}` };
}

/** Desktop's describeStatusFailure: 401/403 refuse the key; 408, 429 and 5xx give no verdict. */
export function classifyStatus(status: number): KeyCheckResult {
  if (status >= 200 && status < 300) return { state: 'connected' };
  if (status === 401 || status === 403) return { state: 'failed', reason: 'rejected', status };
  if (status === 408 || status === 429 || status >= 500)
    return { state: 'unverified', reason: 'status', status };
  return { state: 'failed', reason: 'status', status };
}

type ElevenLabsDetail = {
  code?: string;
  status?: string;
  param?: string;
  loc?: unknown[];
};

/**
 * The answer a key ElevenLabs accepted gets for a request with no audio (desktop's check). Any
 * refusal that names the file counts, so a reworded message doesn't lock a working key out.
 */
function isElevenLabsMissingFile(detail: ElevenLabsDetail | ElevenLabsDetail[] | undefined) {
  if (Array.isArray(detail))
    return detail.some(
      (error) => Array.isArray(error?.loc) && error.loc[error.loc.length - 1] === 'file',
    );
  return detail?.param === 'file';
}

/** A body that isn't JSON reads as no body; a failure while reading it is the request's own. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    // By name: a fetch from another realm throws a SyntaxError that fails instanceof.
    if ((error as Error | undefined)?.name === 'SyntaxError') return null;
    throw error;
  }
}

/**
 * ElevenLabs' answer to a model and no audio: the missing-file refusal means the key was
 * accepted. A key out of credit (402, or the older 401 quota_exceeded) is still the user's key.
 */
async function classifyElevenLabs(response: Response): Promise<KeyCheckResult> {
  const status = response.status;
  if (response.ok || status === 402) return { state: 'connected' };
  const result = classifyStatus(status);
  if (![400, 401, 422].includes(status)) return result;
  const body = (await readJson(response)) as {
    detail?: ElevenLabsDetail | ElevenLabsDetail[];
  } | null;
  const detail = body?.detail;
  if (!Array.isArray(detail) && detail?.status === 'quota_exceeded') return { state: 'connected' };
  if (status === 401) return result;
  if (
    !Array.isArray(detail) &&
    (detail?.code === 'invalid_api_key' || detail?.status === 'invalid_api_key')
  )
    return { state: 'failed', reason: 'rejected', status };
  // ElevenLabs answered, so anything but the missing-file refusal is its error, not no answer.
  return isElevenLabsMissingFile(detail) ? { state: 'connected' } : result;
}

export async function checkProviderKey(
  provider: KeyProviderId,
  apiKey: string,
  fetcher: typeof fetch = fetch,
): Promise<KeyCheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KEY_CHECK_TIMEOUT_MS);
  const elapsed = startTimer();
  const logResult = (result: KeyCheckResult): KeyCheckResult => {
    dlog.info('set', 'key_check', {
      provider,
      state: result.state,
      reason: result.reason,
      status: result.status,
      ms: elapsed(),
    });
    return result;
  };
  try {
    const request = (url: string) =>
      fetcher(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...authHeader(provider, apiKey) },
        signal: controller.signal,
      });
    if (provider === 'elevenlabs') {
      const form = new FormData();
      form.append('model_id', 'scribe_v3');
      const response = await fetcher(PROBES.elevenlabs, {
        method: 'POST',
        headers: { Accept: 'application/json', ...authHeader(provider, apiKey) },
        body: form,
        signal: controller.signal,
      });
      return logResult(await classifyElevenLabs(response));
    }
    let response = await request(PROBES[provider]);
    // A Deepgram project without the token endpoint is checked against its projects instead.
    if (provider === 'deepgram' && response.status === 404)
      response = await request('https://api.deepgram.com/v1/projects');
    // Google refuses a bad key with 400 + API_KEY_INVALID rather than 401.
    if (provider === 'gemini' && response.status === 400) {
      const body = await response.text().catch(() => '');
      if (body.includes('API_KEY_INVALID'))
        return logResult({ state: 'failed', reason: 'rejected', status: 400 });
    }
    const result = classifyStatus(response.status);
    // An OpenRouter management key can't run models, so it is refused like a wrong key.
    if (result.state === 'connected' && provider === 'openrouter') {
      const body = (await response.json().catch(() => null)) as {
        data?: { is_management_key?: boolean; is_provisioning_key?: boolean };
      } | null;
      if (body?.data?.is_management_key || body?.data?.is_provisioning_key)
        return logResult({ state: 'failed', reason: 'managementKey' });
    }
    return logResult(result);
  } catch {
    return logResult({
      state: 'unverified',
      reason: controller.signal.aborted ? 'timeout' : 'network',
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks a typed key on its own: half a second after the last change, with an answer for an
 * older key dropped. `retry` checks the same key again at once.
 */
export function useKeyCheck(
  provider: KeyProviderId,
  apiKey: string,
  check: typeof checkProviderKey = checkProviderKey,
): { state: KeyCheckState; result: KeyCheckResult | null; retry: () => void } {
  const [result, setResult] = useState<KeyCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const revision = useRef(0);
  const checked = useRef('');
  const key = apiKey.trim();

  useEffect(() => {
    const mine = ++revision.current;
    setResult(null);
    setChecking(false);
    if (!key) return;
    // Nothing shows for the first half second, in case more of the key is still coming. A retry
    // of the same key doesn't wait.
    const same = checked.current === `${provider}:${key}`;
    checked.current = `${provider}:${key}`;
    const timer = setTimeout(
      () => {
        setChecking(true);
        void check(provider, key).then((next) => {
          if (revision.current !== mine) return;
          setChecking(false);
          setResult(next);
        });
      },
      same ? 0 : KEY_CHECK_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [provider, key, attempt, check]);

  return {
    state: result ? result.state : checking ? 'checking' : 'idle',
    result,
    retry: () => setAttempt((count) => count + 1),
  };
}
