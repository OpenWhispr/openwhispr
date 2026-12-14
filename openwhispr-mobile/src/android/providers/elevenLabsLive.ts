import { Buffer } from 'buffer';
import {
  SCRIBE_SILENCE_MARKER,
  elevenLabsKeyterms,
  normalizeElevenLabsLanguage,
} from './elevenlabs';
import {
  BYTES_PER_MS,
  LIVE_SAMPLE_RATE,
  computePcm16Rms,
  decodeSocketText,
  joinTranscriptSegments,
  type ByokLiveSession,
  type LiveFailure,
  type LiveWebSocketLike,
} from './liveAudio';

/**
 * ElevenLabs Scribe v3 Live (`scribe_v3_live`) dictation over WebSocket:
 * mints a single-use realtime token so React Native's standard 2-arg `WebSocket` connects without
 * custom headers, paces coalesced 100ms–1000ms chunks on a 100ms tick, pauses behind client commit
 * ACKs, commits pauses past 20s before ElevenLabs' ~35s server cut, and finalizes with 3 commits
 * until 2 consecutive empty `committed_transcript` frames arrive. Any incomplete partial, mid-take
 * drop, or uncommitted speech falls back cleanly to batch `scribe_v3` on the saved `.wav`.
 */

export const ELEVENLABS_TOKEN_URL = 'https://api.elevenlabs.io/v1/single-use-token/realtime_scribe';
export const ELEVENLABS_REALTIME_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
export const ELEVENLABS_LIVE_MODEL = 'scribe_v3_live';

export const TOKEN_TIMEOUT_MS = 5_000;
export const READY_TIMEOUT_MS = 6_000;
export const MAX_HELD_MS = 5_000;
export const SEND_INTERVAL_MS = 100;
export const MAX_CHUNK_MS = 1_000;
export const COMMIT_AFTER_MS = 20_000;
export const COMMIT_PAUSE_MS = 200;
export const PAUSE_RMS = 0.006;
export const COMMIT_SILENCE_MS = 350;
export const COMMIT_ACK_TIMEOUT_MS = 2_000;
export const STOP_COMMITS = 3;
export const BACKLOG_TIMEOUT_MS_PER_SECOND = 150;
export const MAX_REALTIME_KEYTERMS = 50;
export const MAX_REALTIME_KEYTERM_CHARS = 20;
const VAD_SILENCE_SECS = 0.8;
const LIVE_QUEUE_MAX_MS = COMMIT_ACK_TIMEOUT_MS + MAX_CHUNK_MS;

const ADVISORY_ERRORS = new Set([
  'commit_throttled',
  'insufficient_audio_activity',
  'chunk_size_exceeded',
]);

const REFUSED_ERRORS = new Set(['auth_error', 'unaccepted_terms', 'invalid_request']);

export interface ElevenLabsLiveOptions {
  apiKey: string;
  language?: string;
  terms?: string[];
  fetchImpl?: typeof fetch;
  createSocket?: (url: string) => LiveWebSocketLike;
}

interface QueuedSlice {
  pcm: Buffer;
  voiced: boolean;
  quiet: boolean;
}

interface QueuedMessage {
  chunks: QueuedSlice[];
  bytes: number;
  voicedMs: number;
  commit: boolean;
}

interface ServerMessage {
  message_type?: string;
  text?: string;
  error?: string;
}

export function stripScribeSilence(raw: string | undefined): string {
  if (!raw) return '';
  if (raw.trim() === SCRIBE_SILENCE_MARKER) return '';
  return raw
    .replace(/([ \t]*)(?:\[pause\][ \t]*)+/gi, (match, left: string) =>
      left && /[ \t]$/.test(match) ? ' ' : '',
    )
    .trim();
}

export function buildElevenLabsRealtimeUrl(
  token: string,
  options: { language?: string; terms?: string[] } = {},
): string {
  const params = new URLSearchParams({
    model_id: ELEVENLABS_LIVE_MODEL,
    audio_format: `pcm_${LIVE_SAMPLE_RATE}`,
    commit_strategy: 'vad',
    vad_silence_threshold_secs: String(VAD_SILENCE_SECS),
    include_timestamps: 'false',
  });
  const languageCode = normalizeElevenLabsLanguage(options.language);
  if (languageCode) params.set('language_code', languageCode);
  const keyterms = elevenLabsKeyterms(
    options.terms ?? [],
    MAX_REALTIME_KEYTERMS,
    MAX_REALTIME_KEYTERM_CHARS,
  );
  for (const term of keyterms) params.append('keyterms', term);
  return `${ELEVENLABS_REALTIME_URL}?${params.toString()}&token=${encodeURIComponent(token)}`;
}

export function openElevenLabsLiveDictation(options: ElevenLabsLiveOptions): ByokLiveSession {
  const fetcher = options.fetchImpl ?? fetch;
  const createSocket =
    options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as LiveWebSocketLike);

  const startedAt = Date.now();
  const tokenController = new AbortController();
  let socket: LiveWebSocketLike | null = null;
  let socketClosed = false;

  const preSession: { pcm: Buffer; voiced: boolean }[] = [];
  let heldMs = 0;
  const sendQueue: QueuedMessage[] = [];
  let sendQueueBytes = 0;

  let ready = false;
  let finishing = false;
  let cancelled = false;
  let finalizedCleanly = false;
  let failure: LiveFailure | null = null;

  let userAudioMs = 0;
  let streamMs = 0;
  let committedMs = 0;
  let quietBytes = 0;
  let sentQuietMs = 0;
  let sawVadPause = false;
  let voicedMsSinceVadPause = 0;
  let uncommittedSentVoicedMs = 0;
  let lastVoicedStreamMs = 0;
  let lastClientCommitStreamMs = 0;
  let voicedMsAfterClientCommit = 0;
  let commitSentAt: number | null = null;
  let emptyCommits = 0;

  const segments: string[] = [];
  let currentPartial = '';
  let interims = 0;
  let messages = 0;
  let messagesAfterEnd = 0;
  let ended = false;

  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let tokenTimer: ReturnType<typeof setTimeout> | null = null;
  let sendInterval: ReturnType<typeof setInterval> | null = null;
  let wake: (() => void) | null = null;

  const notify = () => wake?.();

  const isSocketOpen = () =>
    socket !== null &&
    !socketClosed &&
    (socket.readyState === undefined || socket.readyState === 1);

  const stopSending = () => {
    if (sendInterval !== null) {
      clearInterval(sendInterval);
      sendInterval = null;
    }
  };

  const cleanup = () => {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    if (tokenTimer !== null) {
      clearTimeout(tokenTimer);
      tokenTimer = null;
    }
    stopSending();
    tokenController.abort();
    preSession.length = 0;
    heldMs = 0;
    sendQueue.length = 0;
    sendQueueBytes = 0;
    if (socket) {
      const active = socket;
      socket = null;
      socketClosed = true;
      active.onopen = active.onmessage = active.onclose = active.onerror = null;
      try {
        active.close(1000);
      } catch {
        // Already closed.
      }
    }
  };

  const fail = (why: LiveFailure) => {
    if (failure) return;
    failure = why;
    cleanup();
    notify();
  };

  const queueEndMs = () => streamMs + sendQueueBytes / BYTES_PER_MS;
  const queuedVoicedMs = () => sendQueue.reduce((sum, item) => sum + item.voicedMs, 0);

  const queueAudio = (pcm: Buffer, voiced: boolean, quiet: boolean) => {
    const maxBytes = MAX_CHUNK_MS * BYTES_PER_MS;
    let offset = 0;
    while (offset < pcm.length) {
      let entry = sendQueue[sendQueue.length - 1];
      if (!entry || entry.commit || entry.bytes >= maxBytes) {
        entry = { chunks: [], bytes: 0, voicedMs: 0, commit: false };
        sendQueue.push(entry);
      }
      const slice = pcm.subarray(offset, offset + maxBytes - entry.bytes);
      const sliceMs = slice.length / BYTES_PER_MS;
      entry.chunks.push({ pcm: slice, voiced, quiet });
      entry.bytes += slice.length;
      if (voiced) entry.voicedMs += sliceMs;
      offset += slice.length;
    }
    sendQueueBytes += pcm.length;
  };

  const queueCommit = () => {
    const silence = Buffer.alloc(COMMIT_SILENCE_MS * BYTES_PER_MS);
    sendQueue.push({
      chunks: [{ pcm: silence, voiced: false, quiet: true }],
      bytes: silence.length,
      voicedMs: 0,
      commit: true,
    });
    sendQueueBytes += silence.length;
    committedMs = queueEndMs();
  };

  const commitInPause = () => {
    const uncommittedMs = queueEndMs() - committedMs;
    const quietMs = quietBytes / BYTES_PER_MS;
    if (uncommittedMs >= COMMIT_AFTER_MS && quietMs >= COMMIT_PAUSE_MS) {
      queueCommit();
    }
  };

  const ingestPcm = (pcm: Buffer, voiced: boolean) => {
    const ms = pcm.length / BYTES_PER_MS;
    userAudioMs += ms;
    const rms = computePcm16Rms(pcm);
    const quiet = rms < PAUSE_RMS;
    quietBytes = quiet ? quietBytes + pcm.length : 0;
    queueAudio(pcm, voiced, quiet);
    commitInPause();
  };

  const isAwaitingCommitAck = (timeoutMs = COMMIT_ACK_TIMEOUT_MS) =>
    commitSentAt !== null && Date.now() - commitSentAt < timeoutMs;

  const sendNext = () => {
    if (!isSocketOpen()) return;
    const entry = sendQueue.shift();
    if (!entry) return;
    sendQueueBytes -= entry.bytes;
    const payload =
      entry.chunks.length === 1
        ? entry.chunks[0].pcm
        : Buffer.concat(
            entry.chunks.map((part) => part.pcm),
            entry.bytes,
          );
    socket!.send(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: payload.toString('base64'),
        commit: entry.commit,
        sample_rate: LIVE_SAMPLE_RATE,
      }),
    );
    if (entry.commit) {
      const commitMs = entry.bytes / BYTES_PER_MS;
      streamMs += commitMs;
      sentQuietMs += commitMs;
      if (sentQuietMs >= VAD_SILENCE_SECS * 1000) {
        sawVadPause = true;
        voicedMsSinceVadPause = 0;
      }
      lastClientCommitStreamMs = streamMs;
      voicedMsAfterClientCommit = 0;
      commitSentAt = Date.now();
      return;
    }
    for (const part of entry.chunks) {
      const partMs = part.pcm.length / BYTES_PER_MS;
      streamMs += partMs;
      if (part.quiet) {
        sentQuietMs += partMs;
        if (sentQuietMs >= VAD_SILENCE_SECS * 1000) {
          sawVadPause = true;
          voicedMsSinceVadPause = 0;
        }
      } else {
        sentQuietMs = 0;
      }
      if (part.voiced) {
        uncommittedSentVoicedMs += partMs;
        voicedMsSinceVadPause += partMs;
        lastVoicedStreamMs = streamMs;
        if (lastClientCommitStreamMs > 0 && streamMs > lastClientCommitStreamMs) {
          voicedMsAfterClientCommit += partMs;
        }
      }
    }
  };

  const sendQueued = () => {
    if (!ready || failure || !isSocketOpen()) return;
    if (sendQueue.length === 0 || isAwaitingCommitAck()) return;
    sendNext();
  };

  const handleMessage = (rawData: unknown) => {
    if (failure || cancelled) return;
    let message: ServerMessage;
    try {
      message = JSON.parse(decodeSocketText(rawData)) as ServerMessage;
    } catch {
      return;
    }
    messages += 1;
    if (ended) messagesAfterEnd += 1;

    const type = message.message_type;
    switch (type) {
      case 'session_started':
        if (ready) break;
        ready = true;
        if (readyTimer !== null) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
        for (const item of preSession.splice(0)) {
          ingestPcm(item.pcm, item.voiced);
        }
        heldMs = 0;
        if (!finishing) {
          stopSending();
          sendInterval = setInterval(sendQueued, SEND_INTERVAL_MS);
        }
        notify();
        break;

      case 'partial_transcript': {
        interims += 1;
        currentPartial = stripScribeSilence(message.text);
        if (currentPartial) emptyCommits = 0;
        break;
      }

      case 'committed_transcript': {
        const cleaned = stripScribeSilence(message.text);
        committedMs = Math.max(committedMs, streamMs);
        const answeredClientCommit = commitSentAt !== null;
        commitSentAt = null;
        currentPartial = '';
        if (answeredClientCommit) {
          if (lastVoicedStreamMs <= lastClientCommitStreamMs) {
            uncommittedSentVoicedMs = 0;
            voicedMsSinceVadPause = 0;
            sawVadPause = false;
            voicedMsAfterClientCommit = 0;
          } else {
            uncommittedSentVoicedMs = voicedMsAfterClientCommit;
            voicedMsSinceVadPause = Math.min(voicedMsSinceVadPause, voicedMsAfterClientCommit);
          }
        } else if (cleaned) {
          uncommittedSentVoicedMs = sawVadPause
            ? Math.min(uncommittedSentVoicedMs, voicedMsSinceVadPause)
            : 0;
          if (!sawVadPause) voicedMsSinceVadPause = 0;
          sawVadPause = false;
        }
        if (cleaned) {
          emptyCommits = 0;
          segments.push(cleaned);
        } else {
          emptyCommits += 1;
        }
        notify();
        break;
      }

      // `include_timestamps=false` disables timestamped twin frames; ignore any stray twin so it
      // cannot double-emit segments or skew `emptyCommits`.
      case 'committed_transcript_with_timestamps':
      case 'committed_transcript_entities':
      case 'edited_transcript':
      case 'warning':
        break;

      case 'session_time_limit_exceeded':
        fail('lost');
        break;

      default:
        if (type && ADVISORY_ERRORS.has(type)) break;
        if (type === 'error' || type?.endsWith('_error') || message.error) {
          if (type && REFUSED_ERRORS.has(type)) fail('refused');
          else if (type === 'quota_exceeded') fail('quota');
          else if (type === 'rate_limited') fail('rate_limited');
          else fail(ready ? 'lost' : 'not_ready');
        }
        break;
    }
  };

  const classifyTokenFailure = async (response: Response): Promise<LiveFailure> => {
    const { status } = response;
    if (status === 402) return 'quota';
    if (status === 429) return 'rate_limited';
    if (status === 400 || status === 401) {
      const body = await response.text().catch(() => '');
      if (/"status"\s*:\s*"quota_exceeded"/.test(body)) return 'quota';
      return 'refused';
    }
    if (status === 403) return 'refused';
    return 'not_ready';
  };

  readyTimer = setTimeout(() => fail('not_ready'), READY_TIMEOUT_MS);
  tokenTimer = setTimeout(() => tokenController.abort(), TOKEN_TIMEOUT_MS);

  void (async () => {
    try {
      const response = await fetcher(ELEVENLABS_TOKEN_URL, {
        method: 'POST',
        headers: { 'xi-api-key': options.apiKey },
        signal: tokenController.signal,
      });
      if (tokenTimer !== null) {
        clearTimeout(tokenTimer);
        tokenTimer = null;
      }
      if (cancelled || failure) return;
      if (!response.ok) {
        fail(await classifyTokenFailure(response));
        return;
      }
      const data = (await response.json()) as { token?: unknown };
      const token = typeof data?.token === 'string' ? data.token.trim() : '';
      if (!token) {
        fail('not_ready');
        return;
      }
      if (cancelled || failure) return;

      const ws = createSocket(
        buildElevenLabsRealtimeUrl(token, { language: options.language, terms: options.terms }),
      );
      socket = ws;
      ws.onmessage = (event) => {
        if (ws === socket) handleMessage(event.data);
      };
      ws.onerror = () => {
        if (ws === socket) fail(ready ? 'lost' : 'not_ready');
      };
      ws.onclose = (event) => {
        if (ws !== socket) return;
        socketClosed = true;
        if (finalizedCleanly) {
          notify();
          return;
        }
        const code = event?.code;
        if (!ready) {
          fail(code === 1007 || code === 1008 ? 'refused' : 'not_ready');
          return;
        }
        fail('lost');
      };
    } catch {
      if (!cancelled && !failure) fail('not_ready');
    } finally {
      if (tokenTimer !== null) {
        clearTimeout(tokenTimer);
        tokenTimer = null;
      }
    }
  })();

  const waitForEvent = (budgetMs: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (failure || cancelled || budgetMs <= 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (wake === done) wake = null;
        resolve();
      }, budgetMs);
      const done = () => {
        clearTimeout(timer);
        if (wake === done) wake = null;
        resolve();
      };
      wake = done;
    });

  const waitUntil = async (done: () => boolean, budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    while (!done() && !failure && !cancelled && Date.now() < deadline) {
      await waitForEvent(Math.max(1, deadline - Date.now()));
    }
  };

  return {
    send(audio, voiced) {
      if (failure || finishing || cancelled) return;
      const pcm = Buffer.from(audio, 'base64');
      const ms = pcm.length / BYTES_PER_MS;
      if (ms <= 0) return;
      if (!ready) {
        heldMs += ms;
        if (heldMs > MAX_HELD_MS) {
          fail('not_ready');
          return;
        }
        preSession.push({ pcm, voiced });
        return;
      }
      ingestPcm(pcm, voiced);
    },

    async finish() {
      finishing = true;
      try {
        if (!ready && !failure) {
          const remainingReadyMs = Math.max(0, startedAt + READY_TIMEOUT_MS - Date.now());
          await waitUntil(() => ready, remainingReadyMs);
        }
        if (!failure && !ready) fail('not_ready');
        stopSending();
        if (failure) return { ok: false, why: failure };
        if (userAudioMs <= 0) return { ok: false, why: 'empty' };

        const flushedMs = sendQueueBytes / BYTES_PER_MS;
        const timeoutMs =
          COMMIT_ACK_TIMEOUT_MS + (flushedMs / 1000) * BACKLOG_TIMEOUT_MS_PER_SECOND;
        const endsOnEmptyCommits = flushedMs <= LIVE_QUEUE_MAX_MS;

        while (!failure && isSocketOpen()) {
          if (isAwaitingCommitAck(timeoutMs)) {
            const waitMs = Math.max(1, commitSentAt! + timeoutMs - Date.now());
            await waitForEvent(waitMs);
            if (commitSentAt !== null && Date.now() - commitSentAt >= timeoutMs) {
              commitSentAt = null;
            }
          } else if (sendQueue.length > 0) {
            sendNext();
          } else {
            break;
          }
        }
        if (failure || !isSocketOpen()) return { ok: false, why: failure ?? 'lost' };

        ended = true;
        for (let i = 0; i < STOP_COMMITS; i++) {
          queueCommit();
          sendNext();
        }
        emptyCommits = 0;

        await waitUntil(() => endsOnEmptyCommits && emptyCommits >= STOP_COMMITS - 1, timeoutMs);

        if (failure || !isSocketOpen()) return { ok: false, why: failure ?? 'lost' };
        if (currentPartial.trim()) return { ok: false, why: 'stalled' };
        if (!endsOnEmptyCommits && commitSentAt !== null) {
          return { ok: false, why: 'stalled' };
        }
        if (
          emptyCommits < STOP_COMMITS - 1 &&
          (queuedVoicedMs() + uncommittedSentVoicedMs > 0 ||
            (commitSentAt !== null && flushedMs > 0))
        ) {
          return { ok: false, why: 'stalled' };
        }

        const text = joinTranscriptSegments(segments).trim();
        if (!text) return { ok: false, why: 'empty' };
        finalizedCleanly = true;
        return { ok: true, text, partialKept: false };
      } finally {
        cleanup();
      }
    },

    cancel() {
      cancelled = true;
      finishing = true;
      failure ??= 'lost';
      cleanup();
      notify();
    },

    stats: () => ({
      audioMs: Math.round(userAudioMs),
      turns: segments.length,
      ready,
      interims,
      unheardMs: Math.round(queuedVoicedMs() + uncommittedSentVoicedMs),
      turnEnded: emptyCommits >= STOP_COMMITS - 1 || (segments.length > 0 && !currentPartial),
      messages,
      messagesAfterEnd,
    }),
  };
}
