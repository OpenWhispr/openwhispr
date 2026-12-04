import { dlog } from '@/android/lib/debugLog';
import {
  MEETING_PAUSE_MS,
  MEETING_SETTINGS_EVENT_ID,
  MEETING_SPEECH_THRESHOLD,
  SETTINGS_WAIT_MS,
  meetingSessionSettings,
  meetingTurns,
} from '@/android/transcription/meetingSessionSettings';
import type { WebSocketLike } from '@/android/transcription/createRealtimeMeetingWs';

function createInnerSocket(sendOverride?: (data: string) => void) {
  const sent: string[] = [];
  const close = jest.fn();
  const inner: WebSocketLike = {
    readyState: 0,
    send: (data) => {
      if (sendOverride) sendOverride(data);
      else sent.push(data);
    },
    close,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  return {
    inner,
    sent: () => sent.map((data) => JSON.parse(data)),
    close,
    open: (event: unknown = { type: 'open' }) => {
      inner.readyState = 1;
      inner.onopen?.(event);
    },
    deliver: (message: object) => inner.onmessage?.({ data: JSON.stringify(message) }),
    serverClose: (code = 1006) => {
      inner.readyState = 3;
      inner.onclose?.({ code });
    },
  };
}

function leg(
  options: { waitForSettings?: boolean; run?: string } = {},
  sendOverride?: (data: string) => void,
) {
  const fake = createInnerSocket(sendOverride);
  const socket = meetingSessionSettings(() => fake.inner, options)('wss://x', []);
  const received: unknown[] = [];
  const onopen = jest.fn();
  const onclose = jest.fn();
  socket.onopen = onopen;
  socket.onclose = onclose;
  socket.onmessage = (event) => received.push(JSON.parse(event.data));
  return {
    ...fake,
    socket,
    received,
    onopen,
    onclose,
    send: (message: object) => socket.send(JSON.stringify(message)),
  };
}

// What OpenWhispr's server (and the phone's key, before this fix) created every session with.
const serverVad = {
  type: 'server_vad',
  threshold: 0.3,
  prefix_padding_ms: 500,
  silence_duration_ms: 800,
};

const createdWithOldSettings = {
  type: 'session.created',
  session: {
    audio: { input: { noise_reduction: { type: 'far_field' }, turn_detection: serverVad } },
  },
};

afterEach(() => {
  jest.restoreAllMocks();
});

it('turns noise reduction off and sets the meeting’s turns once the session exists', () => {
  const { sent, received, open, deliver } = leg();
  open();
  deliver(createdWithOldSettings);
  deliver(createdWithOldSettings);
  expect(received).toEqual([createdWithOldSettings, createdWithOldSettings]);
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
  const { sent, open, deliver } = leg();
  open();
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
  const { sent, open, deliver } = leg();
  open();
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

it('only updates turn detection when noise reduction is already off', () => {
  const { sent, open, deliver } = leg();
  open();
  deliver({
    type: 'session.created',
    session: {
      audio: { input: { noise_reduction: null, turn_detection: serverVad } },
    },
  });
  expect(sent()).toEqual([
    {
      type: 'session.update',
      event_id: MEETING_SETTINGS_EVENT_ID,
      session: {
        type: 'transcription',
        audio: {
          input: {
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

it('sends nothing to a session already set up for a meeting (the phone’s own key)', () => {
  const { sent, open, deliver } = leg();
  open();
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

it('hides OpenAI refusing the update, logs run/leg/code, and forwards other errors', () => {
  const warn = jest.spyOn(dlog, 'warn').mockImplementation(() => {});
  const inners = [createInnerSocket(), createInnerSocket()];
  let index = 0;
  const factory = meetingSessionSettings(() => inners[index++].inner, { run: 'm-abcd' });

  const first = factory('wss://x', []);
  const received: unknown[] = [];
  first.onmessage = (event) => received.push(JSON.parse(event.data));
  inners[0].deliver({
    type: 'error',
    error: { event_id: MEETING_SETTINGS_EVENT_ID, code: 'invalid_value', message: 'nope' },
  });
  inners[0].deliver({ type: 'error', error: { message: 'other' } });
  expect(received).toEqual([{ type: 'error', error: { message: 'other' } }]);

  factory('wss://x', []);
  inners[1].deliver({
    type: 'error',
    error: { event_id: MEETING_SETTINGS_EVENT_ID, code: 'unsupported' },
  });

  expect(warn).toHaveBeenNthCalledWith(1, 'meet', 'ws.settings_refused', {
    run: 'm-abcd',
    n: 1,
    code: 'invalid_value',
  });
  expect(warn).toHaveBeenNthCalledWith(2, 'meet', 'ws.settings_refused', {
    run: 'm-abcd',
    n: 2,
    code: 'unsupported',
  });
});

it('passes a Deepgram or AssemblyAI leg’s events through without sending anything', () => {
  const { sent, received, open, deliver } = leg();
  open();
  const event = { type: 'conversation.item.input_audio_transcription.completed', transcript: 'hi' };
  deliver(event);
  expect(received).toEqual([event]);
  expect(sent()).toEqual([]);
});

describe('Cloud legs wait to open until the meeting settings apply', () => {
  it('holds onopen and readyState until GA session.updated, delivering session events first', () => {
    const order: string[] = [];
    const { socket, sent, open, deliver } = leg({ waitForSettings: true });
    socket.onmessage = (event) =>
      order.push(`msg:${(JSON.parse(event.data) as { type: string }).type}`);
    socket.onopen = (event) => order.push(`open:${(event as { tag?: string })?.tag}`);

    expect(socket.readyState).toBe(0);
    open({ tag: 'ok' });
    expect(socket.readyState).toBe(0);
    expect(order).toEqual([]);

    deliver(createdWithOldSettings);
    expect(sent().map((message) => message.type)).toEqual(['session.update']);
    expect(socket.readyState).toBe(0);
    expect(order).toEqual(['msg:session.created']);

    deliver({ type: 'session.updated', session: {} });
    expect(socket.readyState).toBe(1);
    expect(order).toEqual(['msg:session.created', 'msg:session.updated', 'open:ok']);
  });

  it('holds onopen until legacy transcription_session.updated', () => {
    const { socket, sent, onopen, open, deliver } = leg({ waitForSettings: true });
    open();
    expect(onopen).not.toHaveBeenCalled();

    deliver({
      type: 'transcription_session.created',
      session: { input_audio_noise_reduction: { type: 'far_field' }, turn_detection: serverVad },
    });
    expect(sent().map((message) => message.type)).toEqual(['transcription_session.update']);
    expect(onopen).not.toHaveBeenCalled();

    deliver({ type: 'transcription_session.updated', session: {} });
    expect(socket.readyState).toBe(1);
    expect(onopen).toHaveBeenCalledTimes(1);
  });

  it('opens immediately on session.created when the session needs no change', () => {
    const order: string[] = [];
    const { socket, sent, open, deliver } = leg({ waitForSettings: true });
    socket.onmessage = () => order.push('msg');
    socket.onopen = () => order.push('open');

    open();
    expect(order).toEqual([]);
    deliver({
      type: 'session.created',
      session: { audio: { input: { noise_reduction: null, turn_detection: null } } },
    });
    expect(sent()).toEqual([]);
    expect(socket.readyState).toBe(1);
    expect(order).toEqual(['msg', 'open']);
  });

  it('opens and logs when OpenAI refuses the update, without forwarding the error', () => {
    const warn = jest.spyOn(dlog, 'warn').mockImplementation(() => {});
    const { socket, received, onopen, open, deliver } = leg({
      waitForSettings: true,
      run: 'm-ref1',
    });
    open();
    deliver(createdWithOldSettings);
    expect(onopen).not.toHaveBeenCalled();

    deliver({
      type: 'error',
      error: { event_id: MEETING_SETTINGS_EVENT_ID, code: 'bad_param' },
    });
    expect(socket.readyState).toBe(1);
    expect(onopen).toHaveBeenCalledTimes(1);
    expect(received).toEqual([createdWithOldSettings]);
    expect(warn).toHaveBeenCalledWith('meet', 'ws.settings_refused', {
      run: 'm-ref1',
      n: 1,
      code: 'bad_param',
    });
  });

  it('opens after SETTINGS_WAIT_MS even if OpenAI never answers', () => {
    jest.useFakeTimers();
    try {
      const { socket, onopen, open } = leg({ waitForSettings: true });
      open();
      jest.advanceTimersByTime(SETTINGS_WAIT_MS - 1);
      expect(onopen).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(0);
      jest.advanceTimersByTime(1);
      expect(socket.readyState).toBe(1);
      expect(onopen).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('handles inner.send() throwing on session.update: opens if still OPEN, stays closed if not', () => {
    const openCase = leg({ waitForSettings: true }, () => {
      throw new Error('transient send failure');
    });
    openCase.open();
    expect(() => openCase.deliver(createdWithOldSettings)).not.toThrow();
    expect(openCase.socket.readyState).toBe(1);
    expect(openCase.onopen).toHaveBeenCalledTimes(1);

    const closedCase = leg({ waitForSettings: true }, () => {
      closedCase.inner.readyState = 3;
      throw new Error('socket closed');
    });
    closedCase.open();
    expect(() => closedCase.deliver(createdWithOldSettings)).not.toThrow();
    expect(closedCase.socket.readyState).toBe(3);
    expect(closedCase.onopen).not.toHaveBeenCalled();
  });

  it('clears the timer and never opens after client-initiated socket.close() while waiting', () => {
    jest.useFakeTimers();
    try {
      const { socket, close, onopen, open, deliver } = leg({ waitForSettings: true });
      open();
      socket.close(1000, 'cancelled');
      expect(close).toHaveBeenCalledWith(1000, 'cancelled');
      expect(jest.getTimerCount()).toBe(0);

      deliver({
        type: 'session.created',
        session: { audio: { input: { noise_reduction: null } } },
      });
      jest.advanceTimersByTime(SETTINGS_WAIT_MS);
      expect(onopen).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the timer and never opens after server-initiated onclose while waiting', () => {
    jest.useFakeTimers();
    try {
      const { socket, onopen, onclose, open, serverClose } = leg({ waitForSettings: true });
      open();
      serverClose(1006);
      expect(socket.readyState).toBe(3);
      expect(onclose).toHaveBeenCalledWith({ code: 1006 });
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(SETTINGS_WAIT_MS);
      expect(onopen).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('opens a key’s leg immediately without waiting', () => {
    const { socket, onopen, open } = leg();
    open();
    expect(socket.readyState).toBe(1);
    expect(onopen).toHaveBeenCalledTimes(1);
  });
});

describe('a leg closed before the transport heard it open (Stop while connecting, A73 4 Dec)', () => {
  const flushMicrotasks = () => Promise.resolve().then(() => undefined);

  it('reports the close at once instead of after OpenAI’s handshake', async () => {
    const { socket, onopen, onclose, open, serverClose } = leg({ waitForSettings: true });
    socket.close();
    await flushMicrotasks();
    expect(onclose).toHaveBeenCalledTimes(1);
    // The socket opening and closing late tells the transport nothing more.
    open();
    serverClose(1000);
    expect(onopen).not.toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it('reports the close of a leg still waiting for its settings', async () => {
    const { socket, onopen, onclose, open, deliver } = leg({ waitForSettings: true });
    open();
    deliver(createdWithOldSettings);
    socket.close();
    await flushMicrotasks();
    expect(onopen).not.toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledTimes(1);
    deliver({ type: 'session.updated', session: {} });
    expect(onopen).not.toHaveBeenCalled();
  });

  it('leaves the close of an open leg to the socket', async () => {
    const { socket, onopen, onclose, open, serverClose } = leg();
    open();
    expect(onopen).toHaveBeenCalledTimes(1);
    socket.close();
    await flushMicrotasks();
    expect(onclose).not.toHaveBeenCalled();
    serverClose(1000);
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
