import { Buffer } from 'buffer';
import {
  BYTES_PER_MS,
  ENDS_WITH_UNSPACED_CJK,
  LIVE_SAMPLE_RATE,
  classifyWsUpgradeError,
  computePcm16Rms,
  decodeSocketText,
  joinTranscriptSegments,
  pcmToBase64,
  sanitizeDiagnosticCode,
  slicePcm,
  type ByokLiveSession,
  type LiveFailure,
  type LiveWebSocketLike,
} from './liveAudio';

/**
 * Gemini Transcribe Live 1 (`gemini-transcribe-live-1`) dictation over BidiGenerateContent:
 * decodes binary `ArrayBuffer` frames, requests `VERBATIM` transcription without `realtimeInputConfig`,
 * tracks button-click turn reopens (`#3608`) and `VoiceMeter` speech stalls, and settles in 0ms when
 * the last turn already finalized on trailing silence before Stop. Anything short of a complete
 * transcript returns `{ ok: false }` so `TranscriptionService` runs batch `gemini-transcribe-1` on
 * the saved `.wav`.
 */

export const GEMINI_LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const GEMINI_LIVE_MODEL = 'gemini-transcribe-live-1';

export const READY_WAIT_MS = 1_500;
export const FINAL_WAIT_MS = 2_000;
export const REOPENED_CLICK_WAIT_MS = 450;
export const STALL_SPEECH_MS = 6_000;
export const MISSED_SPEECH_MS = 300;
export const MAX_HELD_MS = 4_000;
export const HELD_BURST_MS = 500;
export const HELD_PACE_INTERVAL_MS = 20;
export const HELD_PACE_CHUNKS_PER_TICK = 2;
export const MAX_WIRE_CHUNK_MS = 100;
export const TURN_REOPEN_RMS = 0.012;
export const MAX_CUSTOM_VOCABULARY = 100;

export interface GeminiLiveOptions {
  apiKey: string;
  /** Only an explicit language is sent; `auto` omits `languageCodes` to preserve punctuation/casing. */
  language?: string;
  terms?: string[];
  createSocket?: (url: string) => LiveWebSocketLike;
}

interface HeldChunk {
  audio: string;
  pcm: Buffer;
  voiced: boolean;
}

interface ServerMessage {
  setupComplete?: unknown;
  error?: { message?: string; code?: number | string; status?: string };
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string; finished?: boolean };
    generationComplete?: boolean;
  };
}

/**
 * Strips any cumulative prefix in `partial` that restates already-completed turns from `completed[0]`
 * (including when Gemini runs turns together without whitespace, e.g. `"First.Second part"`).
 * Exact single-segment matches (e.g. a second `"Yeah."` turn) are preserved as a repeated utterance.
 */
export function stripCumulativePrefix(partial: string, completed: readonly string[]): string {
  if (!partial) return '';
  if (completed.length === 0) return partial.trim();
  let rest = partial;
  let matchedCount = 0;
  for (const segment of completed) {
    const trimmed = rest.trimStart();
    if (!trimmed.startsWith(segment)) break;
    const after = trimmed.slice(segment.length);
    if (
      after.length > 0 &&
      /^[\p{L}\p{N}]/u.test(after) &&
      /[\p{L}\p{N}]$/u.test(segment) &&
      !ENDS_WITH_UNSPACED_CJK.test(segment)
    ) {
      break;
    }
    rest = after;
    matchedCount += 1;
  }
  if (matchedCount === 0) return partial.trim();
  const remainder = rest.trim();
  if (!remainder && completed.length === 1) {
    return partial.trim();
  }
  return remainder;
}

function splitIntoWireChunks(audio: string, voiced: boolean): HeldChunk[] {
  const pcm = Buffer.from(audio, 'base64');
  const maxBytes = MAX_WIRE_CHUNK_MS * BYTES_PER_MS;
  if (pcm.length <= maxBytes) {
    return pcm.length > 0 ? [{ audio: pcmToBase64(pcm), pcm, voiced }] : [];
  }
  const chunks: HeldChunk[] = [];
  for (let offset = 0; offset < pcm.length; offset += maxBytes) {
    const slice = slicePcm(pcm, offset, offset + maxBytes);
    chunks.push({ audio: pcmToBase64(slice), pcm: slice, voiced });
  }
  return chunks;
}

export function openGeminiLiveDictation(options: GeminiLiveOptions): ByokLiveSession {
  const createSocket =
    options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as LiveWebSocketLike);
  const socket = createSocket(`${GEMINI_LIVE_URL}?key=${encodeURIComponent(options.apiKey)}`);
  socket.binaryType = 'arraybuffer';

  const held: HeldChunk[] = [];
  let heldMs = 0;
  let flushTimer: ReturnType<typeof setInterval> | null = null;

  let ready = false;
  let failure: LiveFailure | null = null;
  let finishing = false;
  let cancelled = false;
  let closed = false;
  let closingSelf = false;
  let ended = false;

  let hasCompletedTurn = false;
  let turnEnded = false;
  let reopenedWithoutPartial = false;
  let reopenedLoudChunks = 0;
  let pendingReopenedVoicedMs = 0;
  let untranscribedSpeechMs = 0;
  let audioMs = 0;

  const completedSegments: string[] = [];
  let openTurnPartial = '';
  let sawTranscriptSinceEnd = false;
  let interims = 0;
  let messages = 0;
  let messagesAfterEnd = 0;
  let errorCode: string | undefined;
  let closeCode: number | undefined;
  let wake: (() => void) | null = null;

  const notify = () => wake?.();

  const stopFlushTimer = () => {
    if (flushTimer !== null) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  };

  const close = (detachClose = false) => {
    stopFlushTimer();
    held.length = 0;
    heldMs = 0;
    if (detachClose) socket.onclose = null;
    if (closed) return;
    closed = true;
    socket.onopen = socket.onmessage = socket.onerror = null;
    closingSelf = true;
    try {
      socket.close(1000);
    } catch {
      // Already closed.
    } finally {
      closingSelf = false;
    }
  };

  const fail = (why: LiveFailure) => {
    if (failure) return;
    failure = why;
    close();
    notify();
  };

  const sendWireAudio = (base64Audio: string) => {
    socket.send(
      JSON.stringify({
        realtimeInput: {
          audio: { data: base64Audio, mimeType: `audio/pcm;rate=${LIVE_SAMPLE_RATE}` },
        },
      }),
    );
  };

  const transmit = ({ audio, pcm, voiced }: HeldChunk) => {
    if (failure || cancelled) return;
    const ms = pcm.length / BYTES_PER_MS;
    if (ms <= 0) return;
    sendWireAudio(audio);
    audioMs += ms;

    const loud = voiced || computePcm16Rms(pcm) >= TURN_REOPEN_RMS;
    const wasTurnEnded = turnEnded;
    if (loud) {
      if (turnEnded) {
        turnEnded = false;
        reopenedLoudChunks = 1;
        reopenedWithoutPartial = hasCompletedTurn && !openTurnPartial;
      } else if (reopenedWithoutPartial) {
        reopenedLoudChunks += 1;
        if (reopenedLoudChunks >= 3) {
          reopenedWithoutPartial = false;
        }
      }
    } else if (reopenedWithoutPartial) {
      reopenedLoudChunks = 0;
    }

    // Ignore a single loud chunk right after `turnEnded` (e.g. Stop-tap click) unless sustained
    // speech follows (`reopenedLoudChunks >= 2`) so a tap never triggers missed-speech fallback.
    if (voiced && !wasTurnEnded && (!reopenedWithoutPartial || reopenedLoudChunks >= 2)) {
      untranscribedSpeechMs += pendingReopenedVoicedMs + ms;
      pendingReopenedVoicedMs = 0;
      if (untranscribedSpeechMs >= STALL_SPEECH_MS) {
        fail('stalled');
      }
    } else if (voiced && reopenedWithoutPartial && reopenedLoudChunks === 1) {
      pendingReopenedVoicedMs = ms;
    } else if (!loud) {
      pendingReopenedVoicedMs = 0;
    }
  };

  const startHeldFlush = () => {
    if (held.length === 0) return;
    if (heldMs <= HELD_BURST_MS) {
      held.splice(0).forEach(transmit);
      heldMs = 0;
      notify();
      return;
    }
    const initialChunks = Math.max(1, Math.floor(HELD_BURST_MS / MAX_WIRE_CHUNK_MS));
    for (const chunk of held.splice(0, initialChunks)) {
      heldMs = Math.max(0, heldMs - chunk.pcm.length / BYTES_PER_MS);
      transmit(chunk);
    }
    if (held.length === 0 || failure) {
      heldMs = 0;
      notify();
      return;
    }
    flushTimer = setInterval(() => {
      if (failure || cancelled || held.length === 0) {
        stopFlushTimer();
        heldMs = 0;
        notify();
        return;
      }
      for (const chunk of held.splice(0, HELD_PACE_CHUNKS_PER_TICK)) {
        heldMs = Math.max(0, heldMs - chunk.pcm.length / BYTES_PER_MS);
        transmit(chunk);
      }
      if (held.length === 0) {
        stopFlushTimer();
        heldMs = 0;
        notify();
      }
    }, HELD_PACE_INTERVAL_MS);
  };

  socket.onopen = () => {
    const transcription: Record<string, unknown> = { mode: 'VERBATIM' };
    if (options.language && options.language !== 'auto') {
      transcription.languageCodes = [options.language];
    }
    const vocabulary = (options.terms ?? []).map((term) => term.trim()).filter(Boolean);
    if (vocabulary.length > 0) {
      transcription.customVocabulary = vocabulary.slice(0, MAX_CUSTOM_VOCABULARY);
    }
    socket.send(
      JSON.stringify({
        setup: {
          model: `models/${GEMINI_LIVE_MODEL}`,
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: transcription,
        },
      }),
    );
  };

  socket.onmessage = (event) => {
    if (failure || cancelled) return;
    let message: ServerMessage;
    try {
      message = JSON.parse(decodeSocketText(event.data)) as ServerMessage;
    } catch {
      return;
    }
    messages += 1;
    if (ended) messagesAfterEnd += 1;

    if (message.error) {
      errorCode ??=
        sanitizeDiagnosticCode(message.error.status) ??
        sanitizeDiagnosticCode(message.error.code) ??
        'error';
      fail(ready ? 'lost' : 'refused');
      return;
    }

    if (message.setupComplete && !ready && !failure) {
      ready = true;
      startHeldFlush();
      notify();
    }

    const content = message.serverContent;
    if (!content) return;

    const interim = content.interimInputTranscription?.text;
    if (interim) {
      interims += 1;
      openTurnPartial = interim;
      turnEnded = false;
      reopenedWithoutPartial = false;
      reopenedLoudChunks = 0;
      pendingReopenedVoicedMs = 0;
      untranscribedSpeechMs = 0;
      sawTranscriptSinceEnd = true;
      notify();
    }

    if (content.inputTranscription) {
      const text = content.inputTranscription.text;
      if (content.inputTranscription.finished === false) {
        if (text) {
          interims += 1;
          openTurnPartial += text;
          turnEnded = false;
          reopenedWithoutPartial = false;
          reopenedLoudChunks = 0;
          pendingReopenedVoicedMs = 0;
          untranscribedSpeechMs = 0;
          sawTranscriptSinceEnd = true;
          notify();
        }
      } else if (text?.trim()) {
        completedSegments.push(text.trim());
        openTurnPartial = '';
        reopenedWithoutPartial = false;
        reopenedLoudChunks = 0;
        pendingReopenedVoicedMs = 0;
        untranscribedSpeechMs = 0;
        sawTranscriptSinceEnd = true;
        notify();
      }
    }

    if (content.generationComplete === true) {
      hasCompletedTurn = true;
      turnEnded = true;
      reopenedWithoutPartial = false;
      reopenedLoudChunks = 0;
      pendingReopenedVoicedMs = 0;
      untranscribedSpeechMs = 0;
      notify();
    }
  };

  socket.onerror = (event) => {
    if (cancelled) return;
    const upgrade = !ready ? classifyWsUpgradeError(event) : null;
    if (upgrade) {
      errorCode ??= upgrade.code;
      fail(upgrade.why);
      return;
    }
    fail(ready ? 'lost' : 'not_ready');
  };
  socket.onclose = (event) => {
    if (closingSelf || cancelled) return;
    socket.onclose = null;
    if (typeof event?.code === 'number') {
      closeCode ??= event.code;
    }
    if (!ready) {
      const upgrade = classifyWsUpgradeError(event?.reason);
      if (upgrade) {
        errorCode ??= upgrade.code;
      }
      const why: LiveFailure =
        upgrade?.why ?? (event?.code === 1007 || event?.code === 1008 ? 'refused' : 'not_ready');
      if (!failure) {
        fail(why);
      } else if (failure === 'not_ready' && why !== 'not_ready') {
        failure = why;
      }
      return;
    }
    if (finishing && turnEnded && !failure) {
      notify();
      return;
    }
    if (!failure) {
      fail('lost');
    }
  };

  const waitFor = async (done: () => boolean, budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    while (!done() && !failure && !cancelled && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => {
          if (wake === onWake) wake = null;
          resolve();
        }, remaining);
        const onWake = () => {
          clearTimeout(timer);
          if (wake === onWake) wake = null;
          resolve();
        };
        wake = onWake;
      });
    }
  };

  return {
    send(audio, voiced) {
      if (failure || finishing || cancelled) return;
      const chunks = splitIntoWireChunks(audio, voiced);
      if (chunks.length === 0) return;
      if (ready && flushTimer === null && held.length === 0) {
        for (const chunk of chunks) transmit(chunk);
        return;
      }
      for (const chunk of chunks) {
        held.push(chunk);
        heldMs += chunk.pcm.length / BYTES_PER_MS;
      }
      if (!ready && heldMs > MAX_HELD_MS) {
        fail('not_ready');
      }
    },

    async finish() {
      finishing = true;
      try {
        await waitFor(() => ready, READY_WAIT_MS);
        if (!failure && !ready) fail('not_ready');
        if (failure) return { ok: false, why: failure };

        if (held.length > 0) {
          await waitFor(() => held.length === 0, 1_000);
          if (held.length > 0) {
            stopFlushTimer();
            held.splice(0).forEach(transmit);
            heldMs = 0;
          }
        }
        if (failure) return { ok: false, why: failure };
        if (audioMs <= 0) return { ok: false, why: 'empty' };

        const endSentAt = Date.now();
        ended = true;
        socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));

        if (turnEnded && untranscribedSpeechMs < 200) {
          // Last turn already finalized in trailing silence before Stop: 0ms settle.
        } else if (reopenedWithoutPartial && !openTurnPartial) {
          sawTranscriptSinceEnd = false;
          await waitFor(
            () => turnEnded || sawTranscriptSinceEnd,
            Math.min(REOPENED_CLICK_WAIT_MS, FINAL_WAIT_MS),
          );
          if (!turnEnded && sawTranscriptSinceEnd) {
            const elapsed = Date.now() - endSentAt;
            await waitFor(() => turnEnded, Math.max(0, FINAL_WAIT_MS - elapsed));
          } else if (!turnEnded && !sawTranscriptSinceEnd) {
            // No partial arrived within 450ms: trailing click/breath was non-speech.
            turnEnded = true;
            untranscribedSpeechMs = 0;
            pendingReopenedVoicedMs = 0;
          }
        } else {
          await waitFor(() => turnEnded, FINAL_WAIT_MS);
        }

        if (failure) return { ok: false, why: failure };
        if (untranscribedSpeechMs >= MISSED_SPEECH_MS) {
          return { ok: false, why: 'stalled' };
        }

        const openTail = stripCumulativePrefix(openTurnPartial, completedSegments);
        const text = joinTranscriptSegments([...completedSegments, openTail]).trim();
        if (!text) return { ok: false, why: 'empty' };

        return { ok: true, text, partialKept: Boolean(openTail) };
      } finally {
        close(true);
      }
    },

    cancel() {
      cancelled = true;
      finishing = true;
      if (!failure) {
        failure = 'lost';
      }
      close(true);
      notify();
    },

    stats: () => ({
      audioMs: Math.round(audioMs),
      turns: completedSegments.length,
      ready,
      interims,
      unheardMs: Math.round(untranscribedSpeechMs),
      turnEnded,
      messages,
      messagesAfterEnd,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(closeCode !== undefined ? { closeCode } : {}),
    }),
  };
}
