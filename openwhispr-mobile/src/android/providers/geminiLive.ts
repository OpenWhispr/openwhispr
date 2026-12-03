import { Buffer } from 'buffer';

/**
 * One dictation take on Gemini Live (`gemini-3.5-transcribe-live`): audio goes in while the take
 * records, and Stop ends the stream and collects the transcript. It never decides what the user
 * sees: any result short of a clean transcript is a reason to transcribe the saved recording
 * instead (Google's open bug: a session can stay open and silently stop transcribing).
 * Ported from desktop's src/helpers/geminiLiveStreaming.js.
 */

const URL_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const MODEL = 'gemini-3.5-transcribe-live';
export const LIVE_SAMPLE_RATE = 16000;
const BYTES_PER_MS = (LIVE_SAMPLE_RATE * 2) / 1000;
/** After Stop: how long the connection may still take to be ready, then the last final. */
export const READY_WAIT_MS = 2000;
export const FINAL_WAIT_MS = 3000;
/** Voice sent with no transcript back for this long means the session stopped transcribing. */
export const STALL_SPEECH_MS = 6000;
/** Voice still untranscribed after the last wait: Gemini dropped words, so the batch model runs. */
export const MISSED_SPEECH_MS = 200;
/** Silence sent before audioStreamEnd: Gemini often leaves the last turn open without it. */
const SILENCE_PAD_MS = 1000;
/** Audio held until the session is ready; a session that takes longer is given up on. */
const MAX_HELD_MS = 15000;

export type LiveFailure = 'refused' | 'not_ready' | 'lost' | 'stalled' | 'empty';

export type LiveDictationResult =
  | { ok: true; text: string; partialKept: boolean }
  | { ok: false; why: LiveFailure };

export interface LiveDictationStats {
  audioMs: number;
  turns: number;
  ready: boolean;
  interims: number;
  /** Voice sent since the last transcript event. */
  unheardMs: number;
  turnEnded: boolean;
  /** Server messages, and how many came after audioStreamEnd. */
  messages: number;
  messagesAfterEnd: number;
}

export interface GeminiLiveDictation {
  /** One chunk of base64 PCM16, 16 kHz mono, and whether the bubble's meter heard a voice in it. */
  send(audio: string, voiced: boolean): void;
  /** Ends the audio and waits for the transcript, or the reason there is none. */
  finish(): Promise<LiveDictationResult>;
  cancel(): void;
  stats(): LiveDictationStats;
}

export interface GeminiLiveOptions {
  apiKey: string;
  /** Only a language the user picked: `languageCodes` costs punctuation and casing. */
  language?: string;
  terms?: string[];
  createSocket?: (url: string) => WebSocket;
}

type ServerMessage = {
  setupComplete?: unknown;
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
    generationComplete?: boolean;
  };
};

function decode(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8');
  return '';
}

export function openGeminiLiveDictation(options: GeminiLiveOptions): GeminiLiveDictation {
  const create = options.createSocket ?? ((url: string) => new WebSocket(url));
  const socket = create(`${URL_BASE}?key=${encodeURIComponent(options.apiKey)}`);
  socket.binaryType = 'arraybuffer';

  const held: { audio: string; voiced: boolean }[] = [];
  let heldMs = 0;
  let ready = false;
  let failure: LiveFailure | null = null;
  let finishing = false;
  let turnEnded = false;
  let untranscribedSpeechMs = 0;
  let audioMs = 0;
  const finals: string[] = [];
  let partial = '';
  let interims = 0;
  let messages = 0;
  let messagesAfterEnd = 0;
  let ended = false;
  let wake: (() => void) | null = null;
  const notify = () => wake?.();

  const close = () => {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  };
  const fail = (why: LiveFailure) => {
    failure ??= why;
    notify();
  };

  const sendAudio = (audio: string) =>
    socket.send(
      JSON.stringify({
        realtimeInput: { audio: { data: audio, mimeType: `audio/pcm;rate=${LIVE_SAMPLE_RATE}` } },
      }),
    );
  const transmit = ({ audio, voiced }: { audio: string; voiced: boolean }) => {
    const ms = Buffer.byteLength(audio, 'base64') / BYTES_PER_MS;
    sendAudio(audio);
    audioMs += ms;
    if (!voiced) return;
    turnEnded = false;
    untranscribedSpeechMs += ms;
    if (untranscribedSpeechMs >= STALL_SPEECH_MS) fail('stalled');
  };

  socket.onopen = () => {
    const transcription: Record<string, unknown> = {};
    if (options.language && options.language !== 'auto')
      transcription.languageCodes = [options.language];
    if (options.terms?.length) transcription.customVocabulary = options.terms.slice(0, 100);
    // Audio sent before setupComplete is dropped by the server. No realtimeInputConfig: a short
    // silenceDurationMs made Gemini go deaf for 10+ s on the A73.
    socket.send(
      JSON.stringify({
        setup: {
          model: `models/${MODEL}`,
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: transcription,
        },
      }),
    );
  };

  socket.onmessage = (event) => {
    let message: ServerMessage;
    try {
      message = JSON.parse(decode(event.data)) as ServerMessage;
    } catch {
      return;
    }
    messages++;
    if (ended) messagesAfterEnd++;
    if (message.setupComplete && !ready && !failure) {
      ready = true;
      held.splice(0).forEach(transmit);
      heldMs = 0;
      notify();
    }
    const content = message.serverContent;
    if (!content) return;
    // A partial revises the open turn rather than adding to it.
    const interim = content.interimInputTranscription?.text;
    if (interim) {
      interims++;
      partial = interim;
      turnEnded = false;
      untranscribedSpeechMs = 0;
    }
    const final = content.inputTranscription?.text?.trim();
    if (final) {
      finals.push(final);
      partial = '';
      untranscribedSpeechMs = 0;
    }
    if (content.generationComplete) {
      turnEnded = true;
      notify();
    }
  };

  socket.onerror = () => fail(ready ? 'lost' : 'not_ready');
  socket.onclose = (event) => {
    // Before setup, 1007/1008 is a key Google refuses; after it, any close is a lost connection,
    // except one after the last final, which already holds everything.
    if (!ready) fail(event.code === 1007 || event.code === 1008 ? 'refused' : 'not_ready');
    else if (!(finishing && turnEnded)) fail('lost');
    else notify();
  };

  const waitFor = async (done: () => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    while (!done() && !failure && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deadline - Date.now());
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  };

  // The partial can restate finished turns first, run together ("...October.Before then").
  const openTurn = () => {
    let text = partial;
    for (const segment of finals) {
      const rest = text.trimStart();
      if (!rest.startsWith(segment)) break;
      text = rest.slice(segment.length);
    }
    return text.trim();
  };

  return {
    send(audio, voiced) {
      if (failure || finishing) return;
      if (ready) return transmit({ audio, voiced });
      held.push({ audio, voiced });
      heldMs += Buffer.byteLength(audio, 'base64') / BYTES_PER_MS;
      if (heldMs > MAX_HELD_MS) fail('not_ready');
    },
    async finish() {
      finishing = true;
      try {
        await waitFor(() => ready, READY_WAIT_MS);
        if (!failure && !ready) failure = 'not_ready';
        if (failure) return { ok: false, why: failure };
        const heard = () => turnEnded && !untranscribedSpeechMs;
        if (audioMs > 0 && !heard()) {
          const silence = Buffer.alloc(BYTES_PER_MS * 100).toString('base64');
          for (let ms = 0; ms < SILENCE_PAD_MS; ms += 100) sendAudio(silence);
          socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          ended = true;
          await waitFor(heard, FINAL_WAIT_MS);
        }
        if (failure) return { ok: false, why: failure };
        if (untranscribedSpeechMs >= MISSED_SPEECH_MS) return { ok: false, why: 'stalled' };
        const rest = openTurn();
        const text = [...finals, rest].filter(Boolean).join(' ').trim();
        if (!text) return { ok: false, why: 'empty' };
        return { ok: true, text, partialKept: !!rest };
      } finally {
        close();
      }
    },
    cancel() {
      finishing = true;
      fail('lost');
      close();
    },
    stats: () => ({
      audioMs: Math.round(audioMs),
      turns: finals.length,
      ready,
      interims,
      unheardMs: Math.round(untranscribedSpeechMs),
      turnEnded,
      messages,
      messagesAfterEnd,
    }),
  };
}
