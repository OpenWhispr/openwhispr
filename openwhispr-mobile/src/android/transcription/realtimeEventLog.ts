import { dlog, isDebugLogging, wordCount } from '@/android/lib/debugLog';
import type { TurnDetection } from './meetingSessionSettings';

type LoggedEvent = {
  type?: string;
  item_id?: string;
  error?: { code?: unknown; type?: unknown; event_id?: unknown } | null;
  transcript?: unknown;
  audio_start_ms?: number;
  audio_end_ms?: number;
  session?: {
    turn_detection?: TurnDetection | null;
    input_audio_transcription?: { model?: string; language?: string } | null;
    input_audio_noise_reduction?: { type?: string } | null;
    audio?: {
      input?: {
        turn_detection?: TurnDetection | null;
        transcription?: { model?: string; language?: string } | null;
        noise_reduction?: { type?: string } | null;
      };
    };
  };
};

/**
 * Debug log of what OpenAI did with the audio: the session settings it runs on, where it heard
 * each line start and stop, and how many words each line came back with. Counts and times only.
 */
export function logRealtimeEvent(run: string | undefined, leg: number, raw: unknown): void {
  if (!isDebugLogging() || !raw || typeof raw !== 'object') return;
  const event = raw as LoggedEvent;
  switch (event.type) {
    case 'session.created':
    case 'session.updated':
    case 'transcription_session.created':
    case 'transcription_session.updated': {
      const input = event.session?.audio?.input;
      const turns = input ? input.turn_detection : event.session?.turn_detection;
      const transcription = input ? input.transcription : event.session?.input_audio_transcription;
      const noise = input ? input.noise_reduction : event.session?.input_audio_noise_reduction;
      dlog.info('meet', 'ws.settings', {
        run,
        n: leg,
        event: event.type,
        // A setting the event leaves out stays out of the line; null means OpenAI has it off.
        model: transcription?.model,
        lang: transcription ? (transcription.language ?? 'auto') : undefined,
        noise: noise === undefined ? undefined : (noise?.type ?? 'off'),
        vad: turns === undefined ? undefined : (turns?.type ?? 'off'),
        threshold: turns?.threshold,
        pause_ms: turns?.silence_duration_ms,
        pad_ms: turns?.prefix_padding_ms,
      });
      return;
    }
    case 'input_audio_buffer.speech_started':
      dlog.info('meet', 'ws.speech', {
        run,
        n: leg,
        item: event.item_id,
        start_ms: event.audio_start_ms,
      });
      return;
    case 'input_audio_buffer.speech_stopped':
      dlog.info('meet', 'ws.silence', {
        run,
        n: leg,
        item: event.item_id,
        end_ms: event.audio_end_ms,
      });
      return;
    case 'conversation.item.input_audio_transcription.completed': {
      const transcript = typeof event.transcript === 'string' ? event.transcript : '';
      // liveAdapter clears an interim caption by completing a synthetic `partial_N` item with ''.
      if (
        !transcript &&
        typeof event.item_id === 'string' &&
        event.item_id.startsWith('partial_')
      ) {
        return;
      }
      dlog.info('meet', 'ws.line', {
        run,
        n: leg,
        item: event.item_id,
        words: wordCount(transcript),
      });
      return;
    }
    case 'error':
      // What OpenAI refused (codes and ids, never text).
      dlog.warn('meet', 'ws.error', {
        run,
        n: leg,
        code: typeof event.error?.code === 'string' ? event.error.code : undefined,
        kind: typeof event.error?.type === 'string' ? event.error.type : undefined,
        event: typeof event.error?.event_id === 'string' ? event.error.event_id : undefined,
      });
      return;
    default:
      return;
  }
}
