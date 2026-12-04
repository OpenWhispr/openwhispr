import type { BackgroundUploader as BackgroundUploaderType } from '../../../modules/background-uploader/src';
import { dlog, hostOf, safeError, startTimer } from '@/android/lib/debugLog';

// The native transport's timeout is idle-based; whisper decodes of a 25 MB file
// and long chat completions can stay silent for minutes. Swift clamps it to 300
// and separately stops any request after 10 minutes in total.
const PROVIDER_REQUEST_TIMEOUT_SECONDS = 300;

let requestSequence = 0;

// Hermes has no DOMException global, so cancellations use a plain Error that
// callers recognise by name, as they would a fetch AbortError.
export function abortError(message = 'Provider request cancelled.'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function backgroundUploader(): typeof BackgroundUploaderType {
  const { BackgroundUploader } =
    require('../../../modules/background-uploader/src') as typeof import('../../../modules/background-uploader/src');
  return BackgroundUploader;
}

function requestId(): string {
  requestSequence += 1;
  return `provider-${Date.now()}-${requestSequence}`;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(headers).entries());
}

// One `net provider` line per BYOK request: the host only (never the path, a query or a key), the
// status and how long it took. Never a body, which can echo the request.
function logProvider(
  method: string,
  url: string,
  file: boolean,
  ms: number,
  status?: number,
  error?: unknown,
) {
  const route = `${method} ${hostOf(url).split('@').pop()}`;
  if (error !== undefined) {
    const aborted = (error as { name?: unknown } | null)?.name === 'AbortError';
    if (aborted) dlog.info('net', 'provider.aborted', { route, file, ms });
    else dlog.warn('net', 'provider.failed', { route, file, ms, error: safeError(error) });
    return;
  }
  const fields = { route, file, ms, status };
  if (status !== undefined && status >= 500) dlog.error('net', 'provider', fields);
  else if (status !== undefined && status >= 400) dlog.warn('net', 'provider', fields);
  else dlog.info('net', 'provider', fields);
}

function nativeResponse(result: {
  status: number;
  body: string;
  url: string;
  headers: Record<string, string>;
}): Response {
  const response = new Response(result.body, {
    status: result.status,
    headers: result.headers,
  });
  Object.defineProperty(response, 'url', { value: result.url });
  return response;
}

export async function requestProviderNative(url: string, init: RequestInit): Promise<Response> {
  if (init.body !== undefined && typeof init.body !== 'string') {
    throw new Error('This provider request requires a supported native body type');
  }
  const id = requestId();
  const uploader = backgroundUploader();
  const abort = (): void => uploader.cancelProviderRequest(id);
  if (init.signal?.aborted) {
    throw abortError();
  }
  init.signal?.addEventListener('abort', abort, { once: true });
  const method = init.method === 'GET' ? 'GET' : 'POST';
  const elapsed = startTimer();
  try {
    const result = await uploader
      .requestProvider({
        requestId: id,
        url,
        method,
        headers: headersToRecord(init.headers),
        ...(typeof init.body === 'string' ? { body: init.body } : {}),
        timeoutSeconds: PROVIDER_REQUEST_TIMEOUT_SECONDS,
      })
      .catch((error: unknown) => {
        logProvider(method, url, false, elapsed(), undefined, error);
        throw error;
      });
    logProvider(method, url, false, elapsed(), result.status);
    if (init.signal?.aborted) throw abortError();
    return nativeResponse(result);
  } finally {
    init.signal?.removeEventListener('abort', abort);
  }
}

export interface ProviderFileInput {
  url: string;
  fileUri: string;
  fileFieldName: string;
  fileMimeType: string;
  fileName: string;
  parameters: Record<string, string | string[]>;
  headers: Record<string, string>;
  routeSnapshot?: string;
  recoveryAudioUri?: string;
  signal?: AbortSignal;
}

export interface ProviderFileScope {
  routeSnapshot?: string;
  observe(change: () => void): () => void;
  isCurrent(): boolean;
}

export function createNativeProviderFileRequest(
  createScope?: (routeSnapshot?: string) => ProviderFileScope,
): (input: ProviderFileInput) => Promise<Response> {
  return async function requestProviderFileNative(input: ProviderFileInput): Promise<Response> {
    const scope = createScope?.(input.routeSnapshot);
    const routeSnapshot = scope ? scope.routeSnapshot : input.routeSnapshot;
    const id = requestId();
    const uploader = backgroundUploader();
    const abort = (): void => uploader.cancelProviderRequest(id);
    if (input.signal?.aborted) {
      throw abortError();
    }
    input.signal?.addEventListener('abort', abort, { once: true });
    const stopObserving = scope?.observe(abort);
    const elapsed = startTimer();
    try {
      const result = await uploader
        .requestProvider({
          requestId: id,
          url: input.url,
          method: 'POST',
          headers: input.headers,
          fileUri: input.fileUri,
          fileFieldName: input.fileFieldName,
          fileMimeType: input.fileMimeType,
          fileName: input.fileName,
          // The shared module types its parameters as strings; Android's native writer
          // (ProviderTransport.kt) also sends a list, one form part per value.
          parameters: input.parameters as Record<string, string>,
          routeSnapshot,
          recoveryAudioUri: input.recoveryAudioUri,
          timeoutSeconds: PROVIDER_REQUEST_TIMEOUT_SECONDS,
        })
        .catch((error: unknown) => {
          logProvider('POST', input.url, true, elapsed(), undefined, error);
          throw error;
        });
      logProvider('POST', input.url, true, elapsed(), result.status);
      if (input.signal?.aborted || (scope && !scope.isCurrent())) throw abortError();
      return nativeResponse(result);
    } finally {
      stopObserving?.();
      input.signal?.removeEventListener('abort', abort);
    }
  };
}
