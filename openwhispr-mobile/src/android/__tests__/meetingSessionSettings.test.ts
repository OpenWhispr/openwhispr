import {
  MEETING_PAUSE_MS,
  MEETING_SETTINGS_EVENT_ID,
  MEETING_SPEECH_THRESHOLD,
  SETTINGS_WAIT_MS,
  meetingSessionSettings,
  meetingTurns,
} from '@/android/transcription/meetingSessionSettings';
import type { WebSocketLike } from '@/android/transcription/createRealtimeMeetingWs';

function leg(options: { holdAudio?: boolean } = {}) {
  const sent: string[] = [];
  const inner: WebSocketLike = {
    readyState: 1,
    send: (data) => sent.push(data),
    close: jest.fn(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  const socket = meetingSessionSettings(() => inner, options)('wss://x', []);
  const received: unknown[] = [];
  socket.onmessage = (event) => received.push(JSON.parse(event.data));
  return {
    sent: () => sent.map((data) => JSON.parse(data)),
    received,
    deliver: (message: object) => inner.onmessage?.({ data: JSON.stringify(message) }),
    send: (message: object) => socket.send(JSON.stringify(message)),
    close: () => inner.onclose?.({ code: 1006 }),
  };
}

// What OpenWhispr's server (and the phone's key, before this fix) created every session with.
const serverVad = {
  type: 'server_vad',
  threshold: 0.3,
  prefix_padding_ms: 500,
  silence_duration_ms: 800,
};

it('turns noise reduction off and sets the meeting’s turns once the session exists', () => {
  const { sent, received, deliver } = leg();
  const created = {
    type: 'session.created',
    session: {
      audio: { input: { noise_reduction: { type: 'far_field' }, turn_detection: serverVad } },
    },
  };
  deliver(created);
  deliver(created);
  expect(received).toEqual([created, created]);
  expect(sent()).toEqual([
    {
      type: 'session.update',
      event_id: MEETING_SETTINGS_EVENT_ID,
      session: {
        type: 'transcription',
        audio: {
          input: {
            noise_reduction: null,
            turn_detection: {
              type: 'server_vad',
              threshold: MEETING_SPEECH_THRESHOLD,
              prefix_padding_ms: 500,
              silence_duration_ms: MEETING_PAUSE_MS,
            },
          },
        },
      },
    },
  ]);
});

it('uses the older protocol’s fields for an older session', () => {
  const { sent, deliver } = leg();
  deliver({
    type: 'transcription_session.created',
    session: { input_audio_noise_reduction: { type: 'far_field' }, turn_detection: serverVad },
  });
  expect(sent()).toEqual([
    expect.objectContaining({
      type: 'transcription_session.update',
      session: {
        input_audio_noise_reduction: null,
        turn_detection: expect.objectContaining({
          threshold: MEETING_SPEECH_THRESHOLD,
          silence_duration_ms: MEETING_PAUSE_MS,
        }),
      },
    }),
  ]);
});

it('only turns noise reduction off on a session that ends lines on commit', () => {
  const { sent, deliver } = leg();
  deliver({
    type: 'session.created',
    session: {
      audio: { input: { noise_reduction: { type: 'near_field' }, turn_detection: null } },
    },
  });
  expect(sent()).toEqual([
    expect.objectContaining({
      session: { type: 'transcription', audio: { input: { noise_reduction: null } } },
    }),
  ]);
});

it('sends nothing to a session already set up for a meeting (the phone’s own key)', () => {
  const { sent, deliver } = leg();
  deliver({
    type: 'session.created',
    session: {
      audio: {
        input: {
          noise_reduction: null,
          turn_detection: {
            ...serverVad,
            threshold: MEETING_SPEECH_THRESHOLD,
            silence_duration_ms: MEETING_PAUSE_MS,
          },
        },
      },
    },
  });
  expect(sent()).toEqual([]);
});

it('leaves turn detection other than server VAD alone', () => {
  expect(meetingTurns(null)).toBeNull();
  expect(meetingTurns({ type: 'semantic_vad' })).toBeNull();
});

it('hides OpenAI refusing the update, so the meeting isn’t marked failed', () => {
  const { received, deliver } = leg();
  deliver({ type: 'error', error: { event_id: MEETING_SETTINGS_EVENT_ID, message: 'nope' } });
  deliver({ type: 'error', error: { message: 'other' } });
  expect(received).toEqual([{ type: 'error', error: { message: 'other' } }]);
});

it('passes a Deepgram or AssemblyAI leg’s events through without sending anything', () => {
  const { sent, received, deliver } = leg();
  const event = { type: 'conversation.item.input_audio_transcription.completed', transcript: 'hi' };
  deliver(event);
  expect(received).toEqual([event]);
  expect(sent()).toEqual([]);
});

describe('Cloud legs hold their audio until the meeting settings apply', () => {
  const created = {
    type: 'session.created',
    session: {
      audio: { input: { noise_reduction: { type: 'far_field' }, turn_detection: serverVad } },
    },
  };
  const append = (n: number) => ({ type: 'input_audio_buffer.append', audio: `a${n}` });

  it('sends audio queued before the session existed only after OpenAI confirms the update', () => {
    const { sent, deliver, send } = leg({ holdAudio: true });
    send(append(1));
    send(append(2));
    expect(sent()).toEqual([]);
    deliver(created);
    expect(sent().map((message) => message.type)).toEqual(['session.update']);
    send(append(3));
    deliver({ type: 'session.updated', session: {} });
    expect(sent()).toEqual([
      expect.objectContaining({ type: 'session.update' }),
      append(1),
      append(2),
      append(3),
    ]);
    send(append(4));
    expect(sent().at(-1)).toEqual(append(4));
  });

  it('lets audio go at once to a session that needs no change', () => {
    const { sent, deliver, send } = leg({ holdAudio: true });
    send(append(1));
    deliver({
      type: 'session.created',
      session: { audio: { input: { noise_reduction: null, turn_detection: null } } },
    });
    expect(sent()).toEqual([append(1)]);
  });

  it('lets audio go when OpenAI refuses the update', () => {
    const { sent, deliver, send } = leg({ holdAudio: true });
    send(append(1));
    deliver(created);
    deliver({ type: 'error', error: { event_id: MEETING_SETTINGS_EVENT_ID, code: 'x' } });
    expect(sent().at(-1)).toEqual(append(1));
  });

  it('sends held audio after a while even if OpenAI never answers', () => {
    jest.useFakeTimers();
    try {
      const { sent, send } = leg({ holdAudio: true });
      send(append(1));
      jest.advanceTimersByTime(SETTINGS_WAIT_MS - 1);
      expect(sent()).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(sent()).toEqual([append(1)]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops what it held when the leg closes, and sends nothing later', () => {
    jest.useFakeTimers();
    try {
      const { sent, send, close } = leg({ holdAudio: true });
      send(append(1));
      close();
      jest.advanceTimersByTime(SETTINGS_WAIT_MS);
      expect(sent()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('never holds a key’s leg', () => {
    const { sent, send } = leg();
    send(append(1));
    expect(sent()).toEqual([append(1)]);
  });
});
