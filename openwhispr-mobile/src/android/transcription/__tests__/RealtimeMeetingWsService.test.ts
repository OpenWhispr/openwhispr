// Forked unchanged in src/android/shared: one module for both paths in this test.
jest.mock('@/services/transcription/policyErrors', () =>
  jest.requireActual('@/android/shared/services/transcription/policyErrors'),
);
jest.mock('@/services/transcription/realtimeReconnect', () =>
  jest.requireActual('@/android/shared/services/transcription/realtimeReconnect'),
);
/**
 * Service-level tests for the leg-swap transport: reconnect keeps the mic alive,
 * rotation drains retiring legs, and a terminal give-up preserves the transcript.
 * The WebSocket is injected (a controllable fake); the native mic module, the API
 * client, and expo-network are mocked; timers are faked so the backoff budget and
 * rotation clock elapse deterministically.
 */
import { Buffer } from 'buffer';
import {
  startRealtimeMeetingWs,
  type WebSocketLike,
} from '@/services/transcription/RealtimeMeetingWsService.android';
import { startRealtimeMeetingWs as startIOSMeetingWs } from '@/services/transcription/RealtimeMeetingWsService';
import {
  addPcmStopListener,
  addPcmErrorListener,
} from '../../../../modules/live-pcm-streaming/src/index.android';
import { ROTATION_MS } from '@/services/transcription/realtimeReconnect';
import { MEETING_RECORDING_DISABLED_MESSAGE } from '@/services/transcription/policyErrors';
import { dlog, resetDebugLogForTests } from '@/android/lib/debugLog';
import { api } from '@/lib/apiClient';
import * as Network from 'expo-network';
import { LivePCMStreaming, addPcmFrameListener } from '../../../../modules/live-pcm-streaming/src';

jest.mock('@/lib/apiClient', () => ({
  api: { post: jest.fn() },
}));
jest.mock('@/android/lib/apiClient', () => jest.requireMock('@/lib/apiClient'));

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(),
}));

jest.mock('../../../../modules/live-pcm-streaming/src', () => ({
  DEFAULT_SAMPLE_RATE: 24000,
  LivePCMStreaming: {
    start: jest.fn(),
    stop: jest.fn(),
    isRecording: jest.fn(() => true),
    isAvailable: jest.fn(() => true),
  },
  addPcmFrameListener: jest.fn(),
  addPcmStopListener: jest.fn(),
  addPcmErrorListener: jest.fn(),
}));

jest.mock('../../../../modules/live-pcm-streaming/src/index.android', () =>
  jest.requireMock('../../../../modules/live-pcm-streaming/src'),
);

const FLUSH_MS = 150;

interface WsMessage {
  type: string;
  [key: string]: unknown;
}

/** Controllable stand-in for a leg's WebSocket. Our own close() never fires onclose. */
class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];

  readyState = 0; // CONNECTING
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  closedCode: number | undefined;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    if (this.closed) return;
    this.closed = true;
    this.closedCode = code;
    this.readyState = 3; // CLOSED
  }

  open(): void {
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  /** Open a Cloud leg whose server session already carries the meeting's settings. */
  openCloud(): void {
    this.open();
    this.emit({
      type: 'transcription_session.created',
      session: {
        input_audio_noise_reduction: null,
        turn_detection: { type: 'server_vad', threshold: 0.5, silence_duration_ms: 500 },
      },
    });
  }

  emit(message: WsMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  /** Simulate the server/network closing the socket (fires onclose). */
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }

  parsed(): WsMessage[] {
    return this.sent.map((s) => JSON.parse(s) as WsMessage);
  }

  appends(): WsMessage[] {
    return this.parsed().filter((m) => m.type === 'input_audio_buffer.append');
  }

  appendedBytes(): number {
    return this.appends().reduce((n, a) => n + Buffer.from(a.audio as string, 'base64').length, 0);
  }

  didCommit(): boolean {
    return this.parsed().some((m) => m.type === 'input_audio_buffer.commit');
  }
}

const wsFactory = (url: string, protocols: string[]): WebSocketLike =>
  new FakeWebSocket(url, protocols);

const lastLeg = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

/** Drain the microtask queue (mocked promise chains) without advancing fake time. */
async function flushMicro(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
}

/**
 * Advance fake time onto the rotation seam. advanceTimersByTimeAsync yields a real event-loop
 * turn after every timer it fires, and the flush interval fires 20,000 times before the seam, so
 * walking all of ROTATION_MS that way tied these tests' wall time to CPU load until they hit
 * Jest's timeout. The flush ticks queue no async work, so walk them synchronously and cross only
 * the seam itself (where the rotation's token fetch and leg open run) asynchronously.
 */
async function advanceToRotation(): Promise<void> {
  jest.advanceTimersByTime(ROTATION_MS - 1);
  await jest.advanceTimersByTimeAsync(1);
}

function emitFrame(bytes: number[]): void {
  const calls = (addPcmFrameListener as jest.Mock).mock.calls;
  const cb = calls[calls.length - 1]?.[0] as ((frame: { audio: string }) => void) | undefined;
  cb?.({ audio: Buffer.from(bytes).toString('base64') });
}

const completed = (itemId: string, transcript: string): WsMessage => ({
  type: 'conversation.item.input_audio_transcription.completed',
  item_id: itemId,
  transcript,
});

/** Boot a session and open its first leg. Returns the session + first leg. */
async function boot(
  callbacks: Parameters<typeof startRealtimeMeetingWs>[1] = {},
  opts: Parameters<typeof startRealtimeMeetingWs>[0] = {},
  start = startRealtimeMeetingWs,
): Promise<{ session: Awaited<ReturnType<typeof startRealtimeMeetingWs>>; leg1: FakeWebSocket }> {
  const startPromise = start(opts, callbacks, { wsFactory });
  await flushMicro();
  const leg1 = lastLeg();
  if (start === startRealtimeMeetingWs) leg1.openCloud();
  else leg1.open();
  const session = await startPromise;
  return { session, leg1 };
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeWebSocket.instances = [];
  (api.post as jest.Mock).mockReset().mockResolvedValue({
    clientSecret: 'ek_test',
    model: 'gpt-4o-mini-transcribe',
  });
  (Network.getNetworkStateAsync as jest.Mock).mockReset().mockResolvedValue({ isConnected: true });
  (LivePCMStreaming.start as jest.Mock).mockReset().mockResolvedValue(undefined);
  (LivePCMStreaming.stop as jest.Mock).mockReset().mockResolvedValue(undefined);
  (addPcmFrameListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (addPcmStopListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (addPcmErrorListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('startRealtimeMeetingWs — normal meeting (leg-swap parity)', () => {
  it('streams batched PCM to the leg and returns namespaced utterances on stop', async () => {
    const { session, leg1 } = await boot();

    emitFrame([1, 2, 3, 4]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg1.appends()).toHaveLength(1);
    expect(Buffer.from(leg1.appends()[0].audio as string, 'base64')).toEqual(
      Buffer.from([1, 2, 3, 4]),
    );

    leg1.emit(completed('item_1', 'hello world'));
    const utterances = session.utterances();
    expect(utterances).toHaveLength(1);
    expect(utterances[0]).toMatchObject({ itemId: 'L1:item_1', text: 'hello world' });

    session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(leg1.didCommit()).toBe(true);
    expect(leg1.closed).toBe(true);
  });
});

describe('startRealtimeMeetingWs — token purpose', () => {
  it('declares every mint, including a reconnect, as a meeting', async () => {
    const { leg1 } = await boot({}, { language: 'de' });
    leg1.serverClose(1006);
    await flushMicro();
    lastLeg().openCloud();
    await flushMicro();

    const bodies = (api.post as jest.Mock).mock.calls.map(([, body]) => body);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      expect(body).toEqual({ purpose: 'meeting', streams: 1, language: 'de' });
    }
  });
});

describe('startRealtimeMeetingWs — a client secret from the caller', () => {
  it('opens every leg with it and never calls the token endpoint', async () => {
    const fetchClientSecret = jest.fn(async () => 'ek_own_key');
    const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory, fetchClientSecret });
    await flushMicro();
    lastLeg().open();
    await startPromise;
    lastLeg().serverClose(1006);
    await flushMicro();
    lastLeg().open();
    await flushMicro();

    expect(fetchClientSecret.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(api.post).not.toHaveBeenCalled();
    for (const leg of FakeWebSocket.instances)
      expect(leg.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_own_key']);
  });
});

describe('startRealtimeMeetingWs — org policy refusal', () => {
  const meetingRefusal = (): Error =>
    Object.assign(new Error('Meeting recording is turned off by your organization.'), {
      status: 403,
      code: 'POLICY_MEETING_RECORDING_DISABLED',
    });

  it('rejects the start with the mapped meeting message, before the mic or a socket opens', async () => {
    (api.post as jest.Mock).mockRejectedValue(meetingRefusal());

    await expect(startRealtimeMeetingWs({}, {}, { wsFactory })).rejects.toMatchObject({
      message: MEETING_RECORDING_DISABLED_MESSAGE,
      status: 403,
    });
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('ends a live meeting with the mapped message when the reconnect token is refused, without retrying', async () => {
    const callbacks = { onError: jest.fn() };
    const { leg1 } = await boot(callbacks);

    (api.post as jest.Mock).mockClear().mockRejectedValue(meetingRefusal());
    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledWith({
      error: { message: MEETING_RECORDING_DISABLED_MESSAGE },
    });
  });
});

describe('startRealtimeMeetingWs — reconnect', () => {
  it('reconnects a transient drop without stopping the mic, resuming sends on the new leg', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);

    leg1.serverClose(1006);
    await flushMicro();

    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    // The mic MUST survive a reconnectable close (the whole point of the refactor).
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.openCloud();
    await flushMicro();
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);

    // PCM now flows to the replacement leg.
    emitFrame([9, 9]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg2.appendedBytes()).toBeGreaterThan(0);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('stops cleanly mid-reconnect: no leg is swapped in and the mic stops exactly once', async () => {
    const callbacks = { onReconnected: jest.fn() };
    const { session, leg1 } = await boot(callbacks);

    leg1.serverClose(1006);
    await flushMicro(); // enters reconnect; a replacement leg is connecting
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);

    session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);

    leg2.openCloud(); // in-flight reconnect resolves AFTER stop
    await flushMicro();
    expect(callbacks.onReconnected).not.toHaveBeenCalled();
    expect(leg2.closed).toBe(true);
  });

  it('halts the reconnect loop on stop(): no sockets opened or tokens fetched afterwards', async () => {
    const { session, leg1 } = await boot();

    leg1.serverClose(1006);
    await flushMicro(); // reconnecting; a replacement leg is connecting
    const socketsAtStop = FakeWebSocket.instances.length;
    const tokenCallsAtStop = (api.post as jest.Mock).mock.calls.length;

    session.stop();
    // Advance past the full connect-timeout + backoff budget — nothing new must spawn.
    await jest.advanceTimersByTimeAsync(120_000);
    await flushMicro();

    expect(FakeWebSocket.instances.length).toBe(socketsAtStop);
    expect((api.post as jest.Mock).mock.calls.length).toBe(tokenCallsAtStop);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it('goes terminal once the backoff budget is exhausted, with the transcript intact', async () => {
    const callbacks = { onError: jest.fn(), onClose: jest.fn(), onReconnecting: jest.fn() };
    const { leg1 } = await boot(callbacks);

    leg1.emit(completed('kept', 'keep me'));
    // Every reconnect attempt fails with a status-less (retryable) network error.
    (api.post as jest.Mock).mockRejectedValue(new Error('network down'));

    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(120_000); // well past the ~45s budget
    await flushMicro();

    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it('preserves utterances captured before a terminal reconnect failure', async () => {
    const { session, leg1 } = await boot();
    leg1.emit(completed('kept', 'keep me'));
    (api.post as jest.Mock).mockRejectedValue(new Error('network down'));

    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(120_000);
    await flushMicro();

    expect(session.utterances().map((u) => u.text)).toEqual(['keep me']);
  });

  it('gives up immediately when the reconnect token returns 4xx (no retry storm)', async () => {
    const callbacks = { onError: jest.fn() };
    const { leg1 } = await boot(callbacks);

    (api.post as jest.Mock).mockClear();
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Bad Request'), { status: 400 }),
    );

    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    // A 4xx is deterministic — the strategy must not retry it.
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });
});

describe('startRealtimeMeetingWs — rotation', () => {
  it('opens the new leg BEFORE committing+closing the old, spanning legs with distinct ids', async () => {
    const { session, leg1 } = await boot();
    leg1.emit(completed('a', 'leg one'));

    await advanceToRotation();
    await flushMicro();

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    // Hard-cut ordering: the old leg stays live until the new one is open.
    expect(leg1.didCommit()).toBe(false);
    expect(leg1.closed).toBe(false);

    leg2.openCloud();
    await flushMicro();
    expect(leg1.closed).toBe(false);
    leg1.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    expect(leg1.didCommit()).toBe(true);
    leg1.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty' } });
    await flushMicro();
    expect(leg1.closed).toBe(true);

    // Same raw id "a" recycled by the fresh leg must not overwrite leg one.
    leg2.emit(completed('a', 'leg two'));
    const utterances = session.utterances();
    expect(utterances.map((u) => u.text)).toEqual(['leg one', 'leg two']);
    expect(utterances.map((u) => u.itemId)).toEqual(['L1:a', 'L2:a']);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('falls back to reconnect when a rotation fails, keeping the mic and retiring the old leg', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);

    // The rotation's token fetch fails once; the follow-up reconnect then succeeds.
    (api.post as jest.Mock).mockRejectedValueOnce(new Error('rotate token failed'));
    await advanceToRotation();
    await flushMicro();

    // Rotation failed → fell back to a reconnect (old leg still live meanwhile).
    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.openCloud();
    await flushMicro();

    // The retiring leg closes only after the ordered final commit completes.
    leg1.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    leg1.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty' } });
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);
    expect(leg1.closed).toBe(true);
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('clears the caption on the rotation seam so a stale partial cannot linger', async () => {
    const onPartial = jest.fn();
    const { leg1 } = await boot({ onPartial });

    // An in-progress partial on the old leg (never finalized into a completed).
    leg1.emit({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'x',
      delta: 'half a senten',
    });
    expect(onPartial).toHaveBeenLastCalledWith('half a senten', 'L1:x');

    await advanceToRotation();
    await flushMicro();
    lastLeg().openCloud();
    await flushMicro();

    // The swap cleared the caption even though no completed event arrived.
    expect(onPartial).toHaveBeenLastCalledWith('', '');
  });

  it('routes PCM to exactly one leg across the seam', async () => {
    await boot();

    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.openCloud();
    await flushMicro();

    emitFrame([7, 7, 7, 7]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg2.appendedBytes()).toBeGreaterThan(0);
  });
});

describe('startRealtimeMeetingWs — bounded outage buffer', () => {
  it('drops the oldest audio past the cap and replays only the recent tail on reconnect', async () => {
    // sampleRate 100 → cap = 100 * 2 * 20 = 4000 bytes.
    const { leg1 } = await boot({}, { sampleRate: 100 });

    leg1.serverClose(1006);
    await flushMicro(); // reconnecting; replacement leg connecting, not yet open

    // Buffer far more than the cap while the socket is down.
    for (let i = 0; i < 10; i++) emitFrame(new Array(1000).fill(i % 256));

    const leg2 = lastLeg();
    leg2.openCloud();
    await flushMicro();

    const bytes = leg2.appendedBytes();
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(4000);
  });
});

describe('meeting final transcript drain', () => {
  it('finishes a healthy rotation only after both legs drain independently', async () => {
    const { session, leg1 } = await boot();
    leg1.emit({ type: 'input_audio_buffer.speech_started', item_id: 'old', audio_start_ms: 10 });
    await advanceToRotation();
    const leg2 = lastLeg();
    leg2.openCloud();
    await flushMicro();
    expect(leg1.closed).toBe(false);

    const done = jest.fn();
    const finishing = session.finish!().then(done);
    await flushMicro();
    leg1.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'old' });
    leg1.emit(completed('old', 'Before rotation'));
    await flushMicro();
    expect(leg1.closed).toBe(true);
    expect(done).not.toHaveBeenCalled();
    expect(leg2.didCommit()).toBe(false);

    leg2.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    leg2.emit({ type: 'input_audio_buffer.committed', item_id: 'new' });
    await flushMicro();
    expect(done).not.toHaveBeenCalled();
    leg2.emit(completed('new', 'After rotation'));
    await finishing;
    expect(session.utterances().map((part) => part.text)).toEqual([
      'Before rotation',
      'After rotation',
    ]);
  });

  it('orders overlapping leg results by recording order even without VAD timestamps', async () => {
    const onUtterances = jest.fn();
    const { session, leg1 } = await boot({ onUtterances });
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'first' });
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'second' });
    await advanceToRotation();
    const leg2 = lastLeg();
    leg2.openCloud();
    await flushMicro();
    leg2.emit(completed('new', 'New leg'));
    leg1.emit(completed('second', 'Old leg second'));
    leg1.emit(completed('first', 'Old leg first'));
    expect(session.utterances().map((part) => part.text)).toEqual([
      'Old leg first',
      'Old leg second',
      'New leg',
    ]);
    expect(onUtterances).toHaveBeenLastCalledWith(session.utterances());
    session.stop();
    await flushMicro();
    expect(leg1.closed).toBe(true);
    expect(leg2.closed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps the active final transcript when the retiring leg times out', async () => {
    const { session, leg1 } = await boot();
    leg1.emit(completed('kept', 'Captured before rotation'));
    await advanceToRotation();
    const leg2 = lastLeg();
    leg2.openCloud();
    await flushMicro();
    await jest.advanceTimersByTimeAsync(15001);
    expect(leg1.closed).toBe(true);
    const finishing = session.finish!();
    const check = expect(finishing).rejects.toThrow(/incomplete|interrupted/i);
    await flushMicro();
    expect(leg2.closed).toBe(false);
    leg2.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    leg2.emit({ type: 'input_audio_buffer.committed', item_id: 'last' });
    leg2.emit(completed('last', 'Captured after rotation'));
    await check;
    expect(session.utterances().map((part) => part.text)).toEqual([
      'Captured before rotation',
      'Captured after rotation',
    ]);
  });

  it('waits past an earlier VAD commit for the final explicit commit and transcript', async () => {
    const { session, leg1 } = await boot();
    const done = jest.fn();
    const finishing = session.finish!().then(done);
    await flushMicro();
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'earlier' });
    leg1.emit(completed('earlier', 'Earlier sentence'));
    expect(done).not.toHaveBeenCalled();
    leg1.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    expect(leg1.didCommit()).toBe(true);
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'last' });
    await flushMicro();
    expect(done).not.toHaveBeenCalled();
    leg1.emit(completed('last', 'Final sentence'));
    await finishing;
    expect(session.utterances().map((part) => part.text)).toEqual([
      'Earlier sentence',
      'Final sentence',
    ]);
    expect(leg1.closed).toBe(true);
  });

  it('rejects failed final transcription instead of completing with missing speech', async () => {
    const { session, leg1 } = await boot();
    const finishing = session.finish!();
    const check = expect(finishing).rejects.toThrow('could not be transcribed');
    await flushMicro();
    leg1.emit({ type: 'transcription_session.updated', session: { turn_detection: null } });
    leg1.emit({ type: 'input_audio_buffer.committed', item_id: 'last' });
    leg1.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'last' });
    await check;
    expect(leg1.closed).toBe(true);
  });

  it('shares one finish promise and reports a timeout without promising a saved file', async () => {
    const { session, leg1 } = await boot();
    const first = session.finish!();
    expect(session.finish!()).toBe(first);
    const check = expect(first).rejects.toThrow('Final transcript timed out.');
    await jest.advanceTimersByTimeAsync(15001);
    await check;
    expect(leg1.closed).toBe(true);
  });

  it('never starts the microphone after cancellation during token fetch', async () => {
    let resolve!: (value: unknown) => void;
    (api.post as jest.Mock).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const controller = new AbortController();
    const pending = startRealtimeMeetingWs({ signal: controller.signal }, {}, { wsFactory });
    const check = expect(pending).rejects.toThrow('cancelled');
    controller.abort();
    resolve({ clientSecret: 'late' });
    await check;
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});

describe('upstream iOS transport boundary', () => {
  it('exposes synchronous Stop and passes only the sample rate to native capture', async () => {
    const { session, leg1 } = await boot({}, {}, startIOSMeetingWs);
    expect(Object.keys(session).sort()).toEqual(['stop', 'utterances']);
    expect(LivePCMStreaming.start).toHaveBeenCalledWith(24000);
    expect(addPcmStopListener).not.toHaveBeenCalled();
    expect(addPcmErrorListener).not.toHaveBeenCalled();
    expect(session.stop()).toBeUndefined();
    expect(leg1.didCommit()).toBe(true);
    expect(leg1.closed).toBe(true);
  });

  it('retains upstream final-transcript arrival order', async () => {
    const { session, leg1 } = await boot({}, {}, startIOSMeetingWs);
    leg1.emit({ type: 'input_audio_buffer.speech_started', item_id: 'first', audio_start_ms: 0 });
    leg1.emit({
      type: 'input_audio_buffer.speech_started',
      item_id: 'second',
      audio_start_ms: 1000,
    });
    leg1.emit(completed('second', 'Second finished first.'));
    leg1.emit(completed('first', 'First finished second.'));
    expect(session.utterances().map((u) => u.text)).toEqual([
      'Second finished first.',
      'First finished second.',
    ]);
  });

  it('retains upstream delivery of messages received after Stop', async () => {
    const onUtterance = jest.fn();
    const { session, leg1 } = await boot({ onUtterance }, {}, startIOSMeetingWs);
    session.stop();
    leg1.emit(completed('late', 'Late server text.'));
    expect(onUtterance).toHaveBeenCalledTimes(1);
    expect(session.utterances()[0].text).toBe('Late server text.');
  });

  it('retains upstream handling of an individual transcription failure', async () => {
    const onError = jest.fn();
    const onClose = jest.fn();
    const { leg1 } = await boot({ onError, onClose }, {}, startIOSMeetingWs);
    leg1.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'failed' });
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('ignores the Android abort option on the upstream iOS entry', async () => {
    const controller = new AbortController();
    controller.abort();
    const { session } = await boot({}, { signal: controller.signal, noteId: 7 }, startIOSMeetingWs);
    expect(LivePCMStreaming.start).toHaveBeenCalledWith(24000);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    session.stop();
  });

  it('commits and closes an upstream iOS retiring leg as soon as its replacement opens', async () => {
    const { leg1 } = await boot({}, {}, startIOSMeetingWs);
    await advanceToRotation();
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);
    expect(leg1.closed).toBe(true);
  });

  it('uses the upstream rotation offset captured before replacement connection time', async () => {
    const { session } = await boot({}, {}, startIOSMeetingWs);
    await advanceToRotation();
    const leg2 = lastLeg();
    jest.advanceTimersByTime(5000);
    leg2.open();
    await flushMicro();
    leg2.emit({ type: 'input_audio_buffer.speech_started', item_id: 'new', audio_start_ms: 10 });
    leg2.emit(completed('new', 'Rotated text.'));
    expect(session.utterances()[0].startMs).toBe(ROTATION_MS + 10);
  });
});

describe('Android native capture lifecycle', () => {
  it('forwards notification Stop without discarding the active session', async () => {
    const onStopRequested = jest.fn();
    const { session } = await boot({ onStopRequested });
    const notification = jest.mocked(addPcmStopListener).mock.calls[0][0];
    notification();
    expect(onStopRequested).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    session.stop();
    expect(jest.mocked(addPcmStopListener).mock.results[0].value.remove).toHaveBeenCalled();
    expect(jest.mocked(addPcmErrorListener).mock.results[0].value.remove).toHaveBeenCalled();
  });

  it('retains native interruption as the terminal finalization error', async () => {
    const onError = jest.fn();
    const onClose = jest.fn();
    const { session } = await boot({ onError, onClose });
    jest.mocked(addPcmErrorListener).mock.calls[0][0]({ message: 'Native interruption' });
    expect(onError).toHaveBeenCalledWith({ error: { message: 'Native interruption' } });
    expect(onClose).toHaveBeenCalledTimes(1);
    await expect(session.finish?.()).rejects.toThrow('Native interruption');
  });

  it('does not fetch a token or start capture for an already canceled Android request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      startRealtimeMeetingWs({ signal: controller.signal }, {}, { wsFactory }),
    ).rejects.toThrow('Meeting cancelled.');
    expect(api.post).not.toHaveBeenCalled();
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
  });

  it('does not start Android capture after cancellation during token acquisition', async () => {
    let grant!: (value: { clientSecret: string; model: string }) => void;
    jest.mocked(api.post).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = startRealtimeMeetingWs({ signal: controller.signal }, {}, { wsFactory });
    const rejected = expect(pending).rejects.toThrow('Meeting cancelled.');
    controller.abort();
    grant({ clientSecret: 'synthetic-token', model: 'synthetic-model' });
    await rejected;
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
  });
});

describe('Cloud meeting settings handshake', () => {
  const gaCreatedWithOldSettings: WsMessage = {
    type: 'session.created',
    session: {
      audio: {
        input: {
          noise_reduction: { type: 'far_field' },
          turn_detection: {
            type: 'server_vad',
            threshold: 0.3,
            prefix_padding_ms: 500,
            silence_duration_ms: 800,
          },
        },
      },
    },
  };

  it('waits for session.created → session.update → session.updated before flushing cold-start audio', async () => {
    let resolved = false;
    const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory }).then((s) => {
      resolved = true;
      return s;
    });
    await flushMicro();

    emitFrame([1, 2, 3, 4]);
    emitFrame([5, 6, 7, 8]);

    const leg1 = lastLeg();
    leg1.open();
    await jest.advanceTimersByTimeAsync(FLUSH_MS * 3);
    await flushMicro();
    expect(resolved).toBe(false);
    expect(leg1.appends()).toEqual([]);

    leg1.emit(gaCreatedWithOldSettings);
    emitFrame([9, 10, 11, 12]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS * 2);
    await flushMicro();
    expect(resolved).toBe(false);
    expect(leg1.parsed().map((m) => m.type)).toEqual(['session.update']);
    expect(leg1.appends()).toEqual([]);

    leg1.emit({ type: 'session.updated', session: {} });
    const session = await startPromise;
    expect(leg1.parsed().map((m) => m.type)).toEqual([
      'session.update',
      'input_audio_buffer.append',
    ]);
    expect(Buffer.from(leg1.appends()[0].audio as string, 'base64')).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    );
    session.stop();
  });

  it('preserves buffered PCM in pcmRing when a Cloud leg drops before session.updated', async () => {
    const { session, leg1 } = await boot();

    leg1.serverClose(1006);
    await flushMicro();

    emitFrame([10, 11, 12, 13]);
    emitFrame([14, 15, 16, 17]);

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    leg2.emit(gaCreatedWithOldSettings);
    await jest.advanceTimersByTimeAsync(FLUSH_MS * 2);
    expect(leg2.appends()).toEqual([]);

    // Drop leg2 mid-handshake before session.updated arrives.
    leg2.serverClose(1006);
    await jest.advanceTimersByTimeAsync(2000);
    await flushMicro();

    const leg3 = lastLeg();
    expect(leg3).not.toBe(leg2);
    leg3.open();
    leg3.emit(gaCreatedWithOldSettings);
    leg3.emit({ type: 'session.updated', session: {} });
    await flushMicro();

    expect(leg3.appends()).toHaveLength(1);
    expect(Buffer.from(leg3.appends()[0].audio as string, 'base64')).toEqual(
      Buffer.from([10, 11, 12, 13, 14, 15, 16, 17]),
    );
    session.stop();
  });

  it('runs session.created before openLeg resolves so immediate finish() uses GA session.update', async () => {
    const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
    await flushMicro();
    const leg1 = lastLeg();
    leg1.open();
    leg1.emit(gaCreatedWithOldSettings);
    leg1.emit({ type: 'session.updated', session: {} });
    const session = await startPromise;

    const finishing = session.finish!();
    await flushMicro();

    const updates = leg1.parsed().filter((m) => m.type.endsWith('session.update'));
    expect(updates.map((m) => m.type)).toEqual(['session.update', 'session.update']);
    expect(updates[1]).toEqual({
      type: 'session.update',
      session: { type: 'transcription', audio: { input: { turn_detection: null } } },
    });

    leg1.emit({ type: 'session.updated', session: { audio: { input: { turn_detection: null } } } });
    leg1.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty' } });
    await finishing;
  });

  it('does not log late messages after leg close or session stop', async () => {
    resetDebugLogForTests(true);
    const info = jest.spyOn(dlog, 'info').mockImplementation(() => {});
    try {
      const { session, leg1 } = await boot();
      info.mockClear();

      leg1.emit(completed('live_1', 'hello world'));
      expect(info).toHaveBeenCalledWith(
        'meet',
        'ws.line',
        expect.objectContaining({ n: 1, item: 'live_1', words: 2 }),
      );

      session.stop();
      info.mockClear();

      leg1.emit(completed('late_1', 'should not log'));
      leg1.emit({ type: 'session.updated', session: {} });
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      resetDebugLogForTests(null);
    }
  });
});
