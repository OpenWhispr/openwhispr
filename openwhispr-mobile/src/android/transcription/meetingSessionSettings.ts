import { dlog } from '@/android/lib/debugLog';
import type { WebSocketLike } from '@/android/transcription/createRealtimeMeetingWs';

/**
 * How OpenAI listens to a meeting recorded on the phone. Its sessions (OpenWhispr's server and the
 * phone's own key alike) start with `far_field` noise reduction, a 0.3 speech threshold and an
 * 800 ms pause. On the A73, with two voices played from a laptop across the room, `far_field`
 * cleaned the quieter voice away before OpenAI listened for speech: OpenAI heard no speech for
 * up to 17 s at a time, so those lines were never transcribed (`near_field` left only "Thank
 * you."). With noise reduction off every line reached OpenAI, but at 0.3 the room counted as
 * speech and the meeting never ended a line; 0.5 ends lines at pauses (0.7 added a stray "Thank
 * you."). The pause is half a second because people in a conversation answer within that, and a
 * line holding both voices leaves the speaker labels nothing to tell them apart by.
 */
export const MEETING_SPEECH_THRESHOLD = 0.5;
export const MEETING_PAUSE_MS = 500;

/** Marks our update, so an error OpenAI sends back for it isn't taken for a meeting failure. */
export const MEETING_SETTINGS_EVENT_ID = 'ow_meeting_settings';

type Factory = (url: string, protocols: string[]) => WebSocketLike;

export type TurnDetection = {
  type?: string;
  threshold?: number;
  prefix_padding_ms?: number;
  silence_duration_ms?: number;
};
type NoiseReduction = { type?: string } | null;

const defaultFactory: Factory = (url, protocols) =>
  new WebSocket(url, protocols) as unknown as WebSocketLike;

/**
 * The session's turn detection as a meeting needs it, or null when it already is. A session with
 * no server turn detection (a model that ends lines on commit) keeps none.
 */
export function meetingTurns(current: TurnDetection | null | undefined): TurnDetection | null {
  if (!current || current.type !== 'server_vad') return null;
  if (
    current.threshold === MEETING_SPEECH_THRESHOLD &&
    current.silence_duration_ms === MEETING_PAUSE_MS
  )
    return null;
  return {
    type: 'server_vad',
    threshold: MEETING_SPEECH_THRESHOLD,
    ...(current.prefix_padding_ms !== undefined
      ? { prefix_padding_ms: current.prefix_padding_ms }
      : {}),
    silence_duration_ms: MEETING_PAUSE_MS,
  };
}

/** How long a held leg waits for its settings before sending its audio anyway. */
export const SETTINGS_WAIT_MS = 3000;

/**
 * Sets each OpenAI leg up for a meeting once its session exists: noise reduction off and the
 * meeting's turn detection, keeping every other setting the session was created with (model,
 * language, format). Deepgram and AssemblyAI sockets never send these events, so they pass
 * through untouched.
 *
 * With `holdAudio` (OpenWhispr Cloud, whose server creates the session with the old settings)
 * whatever the transport sends waits until OpenAI has the meeting's settings, so the first
 * seconds of a meeting and the audio replayed after a reconnect are heard with them too. It goes
 * out in order once the session needs no change, OpenAI confirms or refuses the update, or after
 * `SETTINGS_WAIT_MS`. A key's session is created with these settings, so it isn't held.
 */
export function meetingSessionSettings(
  factory: Factory = defaultFactory,
  { holdAudio = false }: { holdAudio?: boolean } = {},
): Factory {
  return (url, protocols) => {
    const inner = factory(url, protocols);
    let sent = false;
    let held: string[] | null = holdAudio ? [] : null;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    const release = () => {
      if (waitTimer) clearTimeout(waitTimer);
      waitTimer = null;
      const queued = held;
      held = null;
      for (const data of queued ?? []) inner.send(data);
    };
    const socket: WebSocketLike = {
      get readyState() {
        return inner.readyState;
      },
      send: (data) => {
        if (!held) return inner.send(data);
        held.push(data);
        waitTimer ??= setTimeout(release, SETTINGS_WAIT_MS);
      },
      close: (code, reason) => {
        if (waitTimer) clearTimeout(waitTimer);
        waitTimer = null;
        held = null;
        inner.close(code, reason);
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    inner.onopen = (event) => socket.onopen?.(event);
    inner.onerror = (event) => socket.onerror?.(event);
    inner.onclose = (event) => {
      if (waitTimer) clearTimeout(waitTimer);
      waitTimer = null;
      held = null;
      socket.onclose?.(event);
    };
    inner.onmessage = (event) => {
      let message: {
        type?: string;
        session?: {
          turn_detection?: TurnDetection | null;
          input_audio_noise_reduction?: NoiseReduction;
          audio?: {
            input?: { turn_detection?: TurnDetection | null; noise_reduction?: NoiseReduction };
          };
        };
        error?: { event_id?: string; code?: string };
      } | null = null;
      try {
        message = typeof event.data === 'string' ? JSON.parse(event.data) : null;
      } catch {
        message = null;
      }
      // OpenAI refused the update: the meeting goes on with the session's own settings.
      if (message?.type === 'error' && message.error?.event_id === MEETING_SETTINGS_EVENT_ID) {
        dlog.warn('meet', 'ws.settings_refused', { code: message.error.code });
        release();
        return;
      }
      socket.onmessage?.(event);
      if (!message) return;
      if (
        sent &&
        (message.type === 'session.updated' || message.type === 'transcription_session.updated')
      ) {
        release();
        return;
      }
      if (sent) return;
      const created = message.type === 'session.created';
      const legacy = message.type === 'transcription_session.created';
      if (!created && !legacy) return;
      const input = created ? message.session?.audio?.input : undefined;
      const turns = meetingTurns(created ? input?.turn_detection : message.session?.turn_detection);
      const noise = created ? input?.noise_reduction : message.session?.input_audio_noise_reduction;
      const quiet = noise != null;
      if (!turns && !quiet) {
        release();
        return;
      }
      sent = true;
      const settings = {
        ...(turns ? { turn_detection: turns } : {}),
        ...(quiet ? { [created ? 'noise_reduction' : 'input_audio_noise_reduction']: null } : {}),
      };
      try {
        inner.send(
          JSON.stringify(
            created
              ? {
                  type: 'session.update',
                  event_id: MEETING_SETTINGS_EVENT_ID,
                  session: { type: 'transcription', audio: { input: settings } },
                }
              : {
                  type: 'transcription_session.update',
                  event_id: MEETING_SETTINGS_EVENT_ID,
                  session: settings,
                },
          ),
        );
      } catch {
        // The leg keeps its session's own settings.
        release();
      }
    };
    return socket;
  };
}
