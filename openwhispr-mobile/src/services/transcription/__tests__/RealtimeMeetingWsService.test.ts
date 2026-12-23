/**
 * Service-level tests for the leg-swap transport: reconnect keeps the mic alive through
 * any outage, rotation hard-cuts seamlessly, a closing leg waits for its last turn, and a
 * terminal give-up preserves the transcript.
 * The WebSocket is injected (a controllable fake); the native mic module, the API
 * client, and expo-network are mocked; timers are faked so the backoff budget and
 * rotation clock elapse deterministically.
 */
import { Buffer } from 'buffer';
import { startRealtimeMeetingWs, type WebSocketLike } from '../RealtimeMeetingWsService';
import {
  ROTATION_MS,
  CONNECT_TIMEOUT_MS,
  STOP_FLUSH_TIMEOUT_MS,
  SHORT_LEG_MS,
} from '../realtimeReconnect';
import { setDebugRotationMs } from '@/lib/debug/meetingDebug';
import { acquireCaptureLease, releaseCaptureLease } from '@/lib/captureLease';
import { MEETING_RECORDING_DISABLED_MESSAGE, UPGRADE_REQUIRED_MESSAGE } from '../policyErrors';
import { api } from '@/lib/apiClient';
import { mapUtterancesToSegments } from '@/lib/notes/cloudMeetingSegments';
import { BACKFILL_CHUNK_MS, BACKFILL_MIN_MS, mergeTranscript } from '@/lib/notes/meetingPostPass';
import { splitWindows } from '@/lib/notes/wavRange';
import * as Network from 'expo-network';
import {
  LivePCMStreaming,
  addPcmFrameListener,
  addCaptureStateListener,
  addRecordingFailedListener,
} from '../../../../modules/live-pcm-streaming/src';

jest.mock('@/lib/apiClient', () => ({
  api: { post: jest.fn() },
}));

jest.mock('@/lib/captureLease', () => ({
  acquireCaptureLease: jest.fn(),
  releaseCaptureLease: jest.fn(),
}));

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(),
  addNetworkStateListener: jest.fn(),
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
  addCaptureStateListener: jest.fn(),
  addRecordingFailedListener: jest.fn(),
}));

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

  emit(message: WsMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  /** Simulate the server/network closing the socket (fires onclose). */
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }

  private parsed(): WsMessage[] {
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

/**
 * Let the open leg live past SHORT_LEG_MS, so closing it reconnects at once instead of
 * through the short-lived-leg backoff. The flush ticks queue no async work.
 */
function ageLeg(): void {
  jest.advanceTimersByTime(SHORT_LEG_MS);
}

function emitFrame(bytes: number[], levels: Record<string, unknown> = {}): void {
  const calls = (addPcmFrameListener as jest.Mock).mock.calls;
  const cb = calls[calls.length - 1]?.[0] as
    | ((frame: { audio: string } & Record<string, unknown>) => void)
    | undefined;
  cb?.({ audio: Buffer.from(bytes).toString('base64'), ...levels });
}

/** The network listener the running reconnect registered. */
function emitNetworkState(state: Partial<Network.NetworkState>): void {
  const calls = (Network.addNetworkStateListener as jest.Mock).mock.calls;
  (calls[calls.length - 1]?.[0] as ((event: Partial<Network.NetworkState>) => void) | undefined)?.(
    state,
  );
}

/** The native writer reports it could not keep the meeting's file. */
function failRecording(): void {
  const calls = (addRecordingFailedListener as jest.Mock).mock.calls;
  (calls[calls.length - 1]?.[0] as (() => void) | undefined)?.();
}

const speechStarted = (itemId: string, audioStartMs: number): WsMessage => ({
  type: 'input_audio_buffer.speech_started',
  item_id: itemId,
  audio_start_ms: audioStartMs,
});

const speechStopped = (itemId: string, audioEndMs: number): WsMessage => ({
  type: 'input_audio_buffer.speech_stopped',
  item_id: itemId,
  audio_end_ms: audioEndMs,
});

const committed = (itemId: string): WsMessage => ({
  type: 'input_audio_buffer.committed',
  item_id: itemId,
});

const commitEmpty: WsMessage = {
  type: 'error',
  error: { code: 'input_audio_buffer_commit_empty' },
};

/** Track whether a promise has settled without awaiting it. */
function track(promise: Promise<void>): { done: () => boolean } {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  return { done: () => settled };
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
): Promise<{ session: Awaited<ReturnType<typeof startRealtimeMeetingWs>>; leg1: FakeWebSocket }> {
  const startPromise = startRealtimeMeetingWs(opts, callbacks, { wsFactory });
  await flushMicro();
  const leg1 = lastLeg();
  leg1.open();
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
  (Network.addNetworkStateListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (LivePCMStreaming.start as jest.Mock).mockReset().mockResolvedValue(undefined);
  (LivePCMStreaming.stop as jest.Mock).mockReset().mockResolvedValue(undefined);
  (addPcmFrameListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (addCaptureStateListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (addRecordingFailedListener as jest.Mock).mockReset().mockReturnValue({ remove: jest.fn() });
  (acquireCaptureLease as jest.Mock).mockReset().mockResolvedValue(undefined);
  (releaseCaptureLease as jest.Mock).mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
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

    const stopped = session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(leg1.didCommit()).toBe(true);
    leg1.emit(commitEmpty);
    await stopped;
    expect(leg1.closed).toBe(true);
  });
});

describe('startRealtimeMeetingWs — token purpose', () => {
  it('declares every mint, including a reconnect, as a meeting', async () => {
    const { leg1 } = await boot({}, { language: 'de' });
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    lastLeg().open();
    await flushMicro();

    const bodies = (api.post as jest.Mock).mock.calls.map(([, body]) => body);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const body of bodies) {
      expect(body).toEqual({
        purpose: 'meeting',
        streams: 1,
        includeLogprobs: true,
        meetingSessionId: expect.stringMatching(uuidRe),
        language: 'de',
      });
    }
    expect(bodies[0].meetingSessionId).toBe(bodies[1].meetingSessionId);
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

  describe('with a recording', () => {
    const recordingUri = 'file:///documents/meeting-7.wav';

    it('refuses the start when the first token is refused, stopping capture', async () => {
      (api.post as jest.Mock).mockRejectedValue(meetingRefusal());
      const callbacks = { onStreamEnded: jest.fn(), onError: jest.fn(), onClose: jest.fn() };

      await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
      await flushMicro();

      expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith({
        error: expect.objectContaining({
          message: MEETING_RECORDING_DISABLED_MESSAGE,
          code: 'POLICY_MEETING_RECORDING_DISABLED',
        }),
        capturing: false,
        refusedStart: true,
      });
      expect(callbacks.onError).toHaveBeenCalledWith({
        error: { message: MEETING_RECORDING_DISABLED_MESSAGE },
      });
      expect(callbacks.onClose).toHaveBeenCalledTimes(1);
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
      expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(0);
    });

    it('refuses the start when the app is too old for the first token', async () => {
      (api.post as jest.Mock).mockRejectedValue(
        Object.assign(new Error(UPGRADE_REQUIRED_MESSAGE), { status: 426 }),
      );
      const callbacks = { onStreamEnded: jest.fn() };

      await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
      await flushMicro();

      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: true }),
      );
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    });

    it('still refuses an online start after the first token request times out', async () => {
      (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({
        isConnected: true,
        isInternetReachable: true,
      });
      (api.post as jest.Mock)
        .mockImplementationOnce(
          () => new Promise((_, reject) => setTimeout(() => reject(meetingRefusal()), 12_100)),
        )
        .mockRejectedValue(meetingRefusal());
      const callbacks = { onStreamEnded: jest.fn(), onReconnecting: jest.fn() };
      const session = await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });

      await jest.advanceTimersByTimeAsync(13_000);

      expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledTimes(2);
      expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: true }),
      );
      expect(FakeWebSocket.instances).toHaveLength(0);
      await session.stop();
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
    });

    it('honors an explicit policy refusal from recording config before trying a provider', async () => {
      const apiWithGet = api as unknown as { get?: jest.Mock };
      apiWithGet.get = jest.fn().mockRejectedValue(meetingRefusal());
      const callbacks = { onStreamEnded: jest.fn() };
      try {
        await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
        await flushMicro();

        expect(apiWithGet.get).toHaveBeenCalledTimes(1);
        expect(api.post).not.toHaveBeenCalled();
        expect(callbacks.onStreamEnded).toHaveBeenCalledWith({
          error: expect.objectContaining({ message: MEETING_RECORDING_DISABLED_MESSAGE }),
          capturing: false,
          refusedStart: true,
        });
        expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
        expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
      } finally {
        delete apiWithGet.get;
      }
    });

    it('stops capture when a Gemini token was granted but OpenAI fallback was refused', async () => {
      const apiWithGet = api as unknown as { get?: jest.Mock };
      apiWithGet.get = jest.fn().mockResolvedValue({ providers: [{ id: 'gemini' }] });
      (api.post as jest.Mock)
        .mockResolvedValueOnce({ gatewayUrl: 'wss://gateway.test', token: 'granted' })
        .mockRejectedValue(meetingRefusal());
      const callbacks = { onStreamEnded: jest.fn() };
      try {
        await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
        await flushMicro();
        lastLeg().serverClose(1006);
        await flushMicro();

        expect(api.post).toHaveBeenCalledTimes(2);
        expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
          expect.objectContaining({ capturing: false, refusedStart: false }),
        );
        expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      } finally {
        delete apiWithGet.get;
      }
    });

    it('closes the active leg without retrying when policy refuses rotation', async () => {
      const callbacks = { onStreamEnded: jest.fn(), onReconnecting: jest.fn() };
      const { session, leg1 } = await boot(callbacks, { recordingUri, sampleRate: 100 });
      await flushMicro();
      emitFrame(new Array(200).fill(3));
      (api.post as jest.Mock).mockClear().mockRejectedValue(meetingRefusal());
      await advanceToRotation();

      expect(api.post).toHaveBeenCalledTimes(1);
      expect(callbacks.onReconnecting).not.toHaveBeenCalled();
      expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: false }),
      );
      expect(leg1.didCommit()).toBe(false);
      expect(leg1.closed).toBe(true);
      expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 1000, replayTail: true }]);
      await session.stop();
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('waits for every earlier rotation after a refusal and ignores replies after close', async () => {
      setDebugRotationMs(500);
      try {
        const onUtterance = jest.fn();
        const { session, leg1 } = await boot({ onUtterance }, { recordingUri, sampleRate: 100 });
        await flushMicro();
        const rotate = async () => {
          emitFrame(new Array(200).fill(7));
          await jest.advanceTimersByTimeAsync(500);
          const next = lastLeg();
          next.open();
          await flushMicro();
          return next;
        };
        const leg2 = await rotate();
        const leg3 = await rotate();
        const queuedReply = leg3.onmessage;
        (api.post as jest.Mock).mockRejectedValue(meetingRefusal());
        await jest.advanceTimersByTimeAsync(500);
        expect(leg3.closed).toBe(true);
        expect(leg3.didCommit()).toBe(false);

        const stopped = session.stop();
        expect(session.stop()).toBe(stopped);
        const progress = track(stopped);
        leg1.emit(committed('first'));
        leg1.emit(completed('first', 'Earlier'));
        await flushMicro();
        expect(leg1.closed).toBe(true);
        expect(progress.done()).toBe(false);

        const queuedFinal = leg2.onmessage;
        leg2.emit(committed('second'));
        leg2.emit(completed('second', 'Later'));
        await stopped;
        expect(leg2.closed).toBe(true);
        expect(jest.getTimerCount()).toBe(0);

        queuedReply?.({ data: JSON.stringify(completed('third', 'Refused leg')) });
        queuedFinal?.({ data: JSON.stringify(completed('late', 'Late reply')) });
        expect(session.utterances().map((u) => u.text)).toEqual(['Earlier', 'Later']);
        expect(onUtterance).toHaveBeenCalledTimes(2);
        expect(session.droppedWindows()).toEqual([]);
        expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      } finally {
        setDebugRotationMs(null);
      }
    });

    it('stops capture when the org refuses a token after the meeting connected', async () => {
      const callbacks = { onStreamEnded: jest.fn(), onError: jest.fn(), onClose: jest.fn() };
      const { leg1 } = await boot(callbacks, { recordingUri });
      await flushMicro(); // the recorded start swaps its first leg in once it opens

      (api.post as jest.Mock).mockClear().mockRejectedValue(meetingRefusal());
      ageLeg();
      leg1.serverClose(1006);
      await flushMicro();

      expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: false }),
      );
      expect(callbacks.onClose).toHaveBeenCalledTimes(1);
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
      expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
    });

    it('is no refused start once a token was granted, even if its leg never opened', async () => {
      const callbacks = { onStreamEnded: jest.fn() };
      await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
      await flushMicro();
      expect(FakeWebSocket.instances).toHaveLength(1);

      (api.post as jest.Mock).mockRejectedValue(meetingRefusal());
      await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 1); // the granted leg never opens
      await jest.advanceTimersByTimeAsync(2000); // the retry asks again and is refused
      await flushMicro();

      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: false }),
      );
    });

    it('keeps a start that went offline between the first request and the refusal', async () => {
      (api.post as jest.Mock)
        .mockRejectedValueOnce(new Error('Network request failed'))
        .mockRejectedValue(meetingRefusal());
      const callbacks = { onStreamEnded: jest.fn() };
      await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
      await flushMicro();
      emitNetworkState({ isConnected: false });
      emitNetworkState({ isConnected: true, isInternetReachable: true });
      await flushMicro();

      expect(api.post).toHaveBeenCalledTimes(2);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: false }),
      );
      expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    });

    it('is no refused start when the refusal comes after an offline start', async () => {
      // Offline at Start: the meeting records for a while before the server first answers.
      (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({ isConnected: false });
      const callbacks = { onStreamEnded: jest.fn() };
      await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(api.post as jest.Mock).not.toHaveBeenCalled();

      (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({ isConnected: true });
      (api.post as jest.Mock).mockRejectedValue(meetingRefusal());
      await jest.advanceTimersByTimeAsync(20_000);
      await flushMicro();

      expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
        expect.objectContaining({ capturing: false, refusedStart: false }),
      );
    });
  });
});

describe('startRealtimeMeetingWs — a recorded meeting whose live stream ends', () => {
  // sampleRate 100 → 200 bytes a second, so a 200-byte frame is 1000 ms of capture;
  // the outage buffer holds 4000 bytes (20 s).
  const SECOND = new Array(200).fill(3);
  const recordingUri = 'file:///documents/meeting-7.wav';
  const unauthorized = (): Error => Object.assign(new Error('Unauthorized'), { status: 401 });

  it('keeps recording when a reconnect token is refused, reading the rest from the file', async () => {
    const callbacks = { onStreamEnded: jest.fn(), onError: jest.fn(), onClose: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { sampleRate: 100, recordingUri });
    emitFrame(SECOND); // 0–1000 ms reaches leg 1, which transcribes all of it
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    leg1.emit(speechStarted('a', 0));
    leg1.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 1000 });
    leg1.emit(completed('a', 'first second'));

    (api.post as jest.Mock).mockClear().mockRejectedValue(unauthorized());
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
    expect(callbacks.onStreamEnded).toHaveBeenCalledWith({
      error: expect.objectContaining({ message: 'Unauthorized' }),
      capturing: true,
      refusedStart: false,
    });
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    expect(releaseCaptureLease).not.toHaveBeenCalled();

    for (let i = 0; i < 30; i++) emitFrame(SECOND); // 1000–31000 ms, past the 20 s buffer
    await jest.advanceTimersByTimeAsync(60_000);
    // The stream is over for good: no more tokens and no more sockets.
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);

    await session.stop();

    // Evicted from the buffer, then still held at Stop: everything after the refusal, no gap.
    expect(session.capturedMs()).toBe(31_000);
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 31_000, replayTail: true }]);
    expect(session.utterances().map((u) => u.text)).toEqual(['first second']);
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('keeps recording when a policy close ends the stream, opening no new leg', async () => {
    const callbacks = { onStreamEnded: jest.fn(), onClose: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { sampleRate: 100, recordingUri });
    await flushMicro();

    ageLeg();
    leg1.serverClose(1008);
    await flushMicro();
    for (let i = 0; i < 3; i++) emitFrame(SECOND);
    await jest.advanceTimersByTimeAsync(60_000);

    expect(callbacks.onStreamEnded).toHaveBeenCalledWith({
      error: expect.objectContaining({ message: 'Realtime WebSocket closed (code 1008)' }),
      capturing: true,
      refusedStart: false,
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    await session.stop();
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 3000, replayTail: true }]);
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it("retires a rotation's still-live leg when its fallback token is refused, and reports once", async () => {
    const callbacks = { onStreamEnded: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { sampleRate: 100, recordingUri });
    await flushMicro();

    // The rotation's token fetch fails, then the reconnect it falls back to is refused.
    (api.post as jest.Mock)
      .mockRejectedValueOnce(new Error('rotate token failed'))
      .mockRejectedValueOnce(unauthorized());
    await advanceToRotation();
    await flushMicro();

    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
    expect(leg1.didCommit()).toBe(true);
    const sentBefore = leg1.appendedBytes();
    emitFrame(SECOND);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    // Nothing more goes to the leg being retired.
    expect(leg1.appendedBytes()).toBe(sentBefore);

    // A close of the retired leg ends nothing twice and reconnects nothing.
    leg1.serverClose(1008);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    await session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it('waits for a retiring rotation when the writer then fails', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100, recordingUri });
    await flushMicro();
    emitFrame(SECOND);
    (api.post as jest.Mock)
      .mockRejectedValueOnce(new Error('rotate token failed'))
      .mockRejectedValueOnce(unauthorized());
    await advanceToRotation();
    expect(leg1.didCommit()).toBe(true);
    failRecording();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);

    const stopped = session.stop();
    const progress = track(stopped);
    await flushMicro();
    expect(progress.done()).toBe(false);
    leg1.emit(committed('last'));
    leg1.emit(completed('last', 'Final words'));
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['Final words']);
    expect(session.droppedWindows()).toEqual([]);
    expect(leg1.closed).toBe(true);
  });

  it('stops capture when the stream ends after the recording already failed', async () => {
    const callbacks = { onStreamEnded: jest.fn(), onError: jest.fn(), onClose: jest.fn() };
    const { leg1 } = await boot(callbacks, { sampleRate: 100, recordingUri });
    await flushMicro();
    failRecording();

    (api.post as jest.Mock).mockClear().mockRejectedValue(unauthorized());
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
    expect(callbacks.onStreamEnded).toHaveBeenCalledWith(
      expect.objectContaining({ capturing: false, refusedStart: false }),
    );
    expect(callbacks.onError).toHaveBeenCalledWith({ error: { message: 'Unauthorized' } });
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('stops capture when the recording fails after the stream ended', async () => {
    const callbacks = { onStreamEnded: jest.fn(), onError: jest.fn(), onClose: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { sampleRate: 100, recordingUri });
    await flushMicro();

    (api.post as jest.Mock).mockClear().mockRejectedValue(unauthorized());
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    failRecording();
    await flushMicro();

    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(2);
    expect(callbacks.onStreamEnded).toHaveBeenLastCalledWith(
      expect.objectContaining({ capturing: false, refusedStart: false }),
    );
    expect(callbacks.onError).toHaveBeenCalledWith({
      error: { message: 'The recording could not be saved' },
    });
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);

    // Stop afterwards finds the session already over and stops nothing twice.
    await session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });
});

describe('startRealtimeMeetingWs — reconnect', () => {
  it('reconnects a transient drop without stopping the mic, resuming sends on the new leg', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    // The mic MUST survive a reconnectable close (the whole point of the refactor).
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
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

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // enters reconnect; a replacement leg is connecting
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);

    void session.stop();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);

    leg2.open(); // in-flight reconnect resolves AFTER stop
    await flushMicro();
    expect(callbacks.onReconnected).not.toHaveBeenCalled();
    expect(leg2.closed).toBe(true);
  });

  it('halts the reconnect loop on stop(): no sockets opened or tokens fetched afterwards', async () => {
    const { session, leg1 } = await boot();

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // reconnecting; a replacement leg is connecting
    const socketsAtStop = FakeWebSocket.instances.length;
    const tokenCallsAtStop = (api.post as jest.Mock).mock.calls.length;

    void session.stop();
    // Advance past the connect timeout and several backoff steps — nothing new must spawn.
    await jest.advanceTimersByTimeAsync(120_000);
    await flushMicro();

    expect(FakeWebSocket.instances.length).toBe(socketsAtStop);
    expect((api.post as jest.Mock).mock.calls.length).toBe(tokenCallsAtStop);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps the mic through an outage longer than the old budget', async () => {
    const callbacks = { onError: jest.fn(), onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({ isConnected: false });

    leg1.serverClose(1006);
    await flushMicro();
    // Backoff 1+2+4+8 s, then 15 s a step: 300 s covers well over 20 failed attempts.
    await jest.advanceTimersByTimeAsync(300_000);
    await flushMicro();

    // A sample at close, then one per scheduled retry.
    expect((Network.getNetworkStateAsync as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(
      21,
    );
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);

    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({ isConnected: true });
    await jest.advanceTimersByTimeAsync(15_000);
    await flushMicro();
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    await flushMicro();
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);

    emitFrame([5, 5]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg2.appendedBytes()).toBeGreaterThan(0);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('preserves utterances captured before a terminal reconnect failure', async () => {
    const { session, leg1 } = await boot({ onError: jest.fn() });
    leg1.emit(completed('kept', 'keep me'));
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );

    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(120_000);
    await flushMicro();

    expect(session.utterances().map((u) => u.text)).toEqual(['keep me']);
  });

  it('still ends the session when the token endpoint answers 4xx', async () => {
    const callbacks = { onError: jest.fn(), onClose: jest.fn() };
    const { leg1 } = await boot(callbacks);

    (api.post as jest.Mock).mockClear();
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );

    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    // A 4xx is deterministic — the strategy must not retry it.
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });

  it('retries a 408 from the token endpoint and keeps the mic', async () => {
    const callbacks = { onError: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);

    (api.post as jest.Mock)
      .mockClear()
      .mockRejectedValueOnce(Object.assign(new Error('Request Timeout'), { status: 408 }));
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(1_000); // the first backoff step
    await flushMicro();

    expect(api.post as jest.Mock).toHaveBeenCalledTimes(2);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    lastLeg().open();
    await flushMicro();
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
  });

  it('backs off when every new leg is closed at once', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const { session, leg1 } = await boot();
    // The first leg lived long enough, so its reconnect starts straight away.
    jest.advanceTimersByTime(10_000);
    (api.post as jest.Mock).mockClear();

    leg1.serverClose(1006);
    await flushMicro();
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);

    // Each replacement opens and closes at once. Jitter takes a quarter off each wait.
    for (const [index, waitMs] of [750, 1_500, 3_000].entries()) {
      const leg = lastLeg();
      leg.open();
      await flushMicro();
      leg.serverClose(1006);
      await flushMicro();
      await jest.advanceTimersByTimeAsync(waitMs - 1);
      await flushMicro();
      expect(api.post as jest.Mock).toHaveBeenCalledTimes(index + 1);
      await jest.advanceTimersByTimeAsync(1);
      await flushMicro();
      expect(api.post as jest.Mock).toHaveBeenCalledTimes(index + 2);
    }

    // Stop during the next wait: nothing more is fetched or opened.
    const leg = lastLeg();
    leg.open();
    await flushMicro();
    leg.serverClose(1006);
    await flushMicro();
    const sockets = FakeWebSocket.instances.length;
    await session.stop();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(4);
    expect(FakeWebSocket.instances.length).toBe(sockets);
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

    leg2.open();
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);
    leg1.emit(commitEmpty); // nothing left to transcribe: the old leg closes
    await flushMicro();
    expect(leg1.closed).toBe(true);

    // Same raw id "a" recycled by the fresh leg must not overwrite leg one.
    leg2.emit(completed('a', 'leg two'));
    const utterances = session.utterances();
    expect(utterances.map((u) => u.text)).toEqual(['leg one', 'leg two']);
    expect(utterances.map((u) => u.itemId)).toEqual(['L1:a', 'L2:a']);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('rotates at the debug interval when a development build sets one', async () => {
    setDebugRotationMs(120_000);
    try {
      const { leg1 } = await boot();

      jest.advanceTimersByTime(120_000 - 1);
      await flushMicro();
      expect(lastLeg()).toBe(leg1);

      await jest.advanceTimersByTimeAsync(1);
      await flushMicro();
      expect(lastLeg()).not.toBe(leg1);
    } finally {
      setDebugRotationMs(null);
    }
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
    leg2.open();
    await flushMicro();

    // The still-live old leg is retired (committed + closed) — no leaked socket.
    expect(leg1.didCommit()).toBe(true);
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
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
    lastLeg().open();
    await flushMicro();

    // The swap cleared the caption even though no completed event arrived.
    expect(onPartial).toHaveBeenLastCalledWith('', '');
  });

  it('includes the retiring leg when a rotation callback stops the session', async () => {
    const onPartial = jest.fn();
    const { session, leg1 } = await boot({ onPartial });
    onPartial.mockImplementationOnce(() => session.stop());
    await advanceToRotation();
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();
    expect(leg2.didCommit()).toBe(true);
    const stopped = session.stop();
    const progress = track(stopped);
    leg2.emit(commitEmpty);
    await flushMicro();
    expect(progress.done()).toBe(false);
    leg1.emit(committed('last'));
    leg1.emit(completed('last', 'Previous leg'));
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['Previous leg']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores a queued message from a rotation that opened as Stop took over', async () => {
    const { session, leg1 } = await boot();
    await advanceToRotation();
    const next = lastLeg();
    next.open();
    const queued = next.onmessage;
    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;
    expect(next.closed).toBe(true);
    queued?.({ data: JSON.stringify(completed('late', 'Late reply')) });
    expect(session.utterances()).toEqual([]);
  });

  it('routes PCM to exactly one leg across the seam', async () => {
    await boot();

    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open();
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

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // reconnecting; replacement leg connecting, not yet open

    // Buffer far more than the cap while the socket is down.
    for (let i = 0; i < 10; i++) emitFrame(new Array(1000).fill(i % 256));

    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    const bytes = leg2.appendedBytes();
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(4000);
  });
});

describe('startRealtimeMeetingWs — capture lease', () => {
  it('acquires the lease before the mic starts', async () => {
    const order: string[] = [];
    (acquireCaptureLease as jest.Mock).mockImplementation(async () => {
      order.push('acquire');
    });
    (LivePCMStreaming.start as jest.Mock).mockImplementation(async () => {
      order.push('start');
    });

    await boot();

    expect(order).toEqual(['acquire', 'start']);
    expect(acquireCaptureLease).toHaveBeenCalledWith('meeting-cloud');
  });

  it('does not start the mic until the acquire has resolved', async () => {
    let grant: () => void = () => undefined;
    (acquireCaptureLease as jest.Mock).mockReturnValue(
      new Promise<void>((resolve) => {
        grant = resolve;
      }),
    );

    const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
    await flushMicro();
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();

    grant();
    await flushMicro();
    expect(LivePCMStreaming.start).toHaveBeenCalledTimes(1);
    lastLeg().open();
    await startPromise;
  });

  it('releases only after the mic has stopped', async () => {
    const { session } = await boot();
    let finishStop: () => void = () => undefined;
    (LivePCMStreaming.stop as jest.Mock).mockReturnValue(
      new Promise<void>((resolve) => {
        finishStop = resolve;
      }),
    );

    const stopSettled = jest.fn();
    const stopped = session.stop().then(stopSettled);
    // Even after the WebSocket leg finishes draining, stop() must wait for LivePCMStreaming.stop().
    lastLeg().emit(commitEmpty);
    await flushMicro();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).not.toHaveBeenCalled();
    expect(stopSettled).not.toHaveBeenCalled();

    finishStop();
    await stopped;
    expect(stopSettled).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledWith('meeting-cloud');
  });

  it('stop() still waits for LivePCMStreaming.stop() when no socket is open', async () => {
    let finishStop: () => void = () => undefined;
    (LivePCMStreaming.stop as jest.Mock).mockReturnValue(
      new Promise<void>((resolve) => {
        finishStop = resolve;
      }),
    );
    // Recording-backed session starts capture before the first socket connects.
    const session = await startRealtimeMeetingWs(
      { recordingUri: 'file:///docs/meeting-1.wav' },
      {},
      { wsFactory },
    );

    const stopSettled = jest.fn();
    const stopped = session.stop().then(stopSettled);
    await flushMicro();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(stopSettled).not.toHaveBeenCalled();

    finishStop();
    await stopped;
    expect(stopSettled).toHaveBeenCalledTimes(1);
  });

  it('still releases when the native stop rejects', async () => {
    const { session } = await boot();
    (LivePCMStreaming.stop as jest.Mock).mockRejectedValue(new Error('stop failed'));

    void session.stop();
    await flushMicro();

    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('releases when the mic fails to start', async () => {
    (LivePCMStreaming.start as jest.Mock).mockRejectedValue(new Error('mic busy'));

    await expect(startRealtimeMeetingWs({}, {}, { wsFactory })).rejects.toThrow('mic busy');

    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledWith('meeting-cloud');
  });

  it('releases when the first leg never opens', async () => {
    const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
    // Handled now: it rejects while the timers advance, before the assertion below awaits it.
    startPromise.catch(() => undefined);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 1);
    await expect(startPromise).rejects.toThrow('connect timeout');
    await flushMicro();

    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('releases when the token is refused mid-meeting', async () => {
    const { leg1 } = await boot({ onError: jest.fn() });
    expect(releaseCaptureLease).not.toHaveBeenCalled();

    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Bad Request'), { status: 400 }),
    );
    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('releases once when stop is called twice', async () => {
    const { session } = await boot();

    void session.stop();
    void session.stop();
    await flushMicro();

    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });
});

describe('startRealtimeMeetingWs — stop finishes the last turn', () => {
  it('waits for the last turn before closing', async () => {
    const { session, leg1 } = await boot();

    const stopped = session.stop();
    const progress = track(stopped);
    expect(leg1.didCommit()).toBe(true);
    await flushMicro();
    expect(leg1.closed).toBe(false);

    leg1.emit(committed('A'));
    await jest.advanceTimersByTimeAsync(500);
    expect(progress.done()).toBe(false);
    leg1.emit(completed('A', 'last words'));
    await stopped;

    expect(session.utterances().map((u) => u.itemId)).toContain('L1:A');
    expect(leg1.closed).toBe(true);
  });

  it('resolves at once when the buffer was already empty', async () => {
    const { session, leg1 } = await boot();

    const progress = track(session.stop());
    leg1.emit(commitEmpty);
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(leg1.closed).toBe(true);
  });

  it('gives up waiting after 3 s', async () => {
    const { session, leg1 } = await boot();

    const progress = track(session.stop());
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS - 1);
    expect(progress.done()).toBe(false);
    expect(leg1.closed).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await flushMicro();
    expect(progress.done()).toBe(true);
    expect(leg1.closed).toBe(true);
  });

  it('does not wait when no socket is open', async () => {
    const { session, leg1 } = await boot();
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // reconnecting; the replacement leg is still connecting
    const leg2 = lastLeg();

    const progress = track(session.stop());
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(leg2.closed).toBe(true);
    expect(leg2.didCommit()).toBe(false);
  });

  it('stops the mic before waiting', async () => {
    const { session, leg1 } = await boot();
    const order: string[] = [];
    (LivePCMStreaming.stop as jest.Mock).mockImplementation(async () => {
      order.push('mic-stop');
    });
    const send = leg1.send.bind(leg1);
    leg1.send = (data: string): void => {
      if ((JSON.parse(data) as WsMessage).type === 'input_audio_buffer.commit') {
        order.push('commit');
      }
      send(data);
    };

    const progress = track(session.stop());

    expect(order).toEqual(['mic-stop', 'commit']);
    expect(progress.done()).toBe(false);
    leg1.emit(commitEmpty);
    await flushMicro();
    expect(progress.done()).toBe(true);
  });

  it('keeps a turn that completes on the old leg after a rotation', async () => {
    const { session, leg1 } = await boot();
    leg1.emit(committed('B')); // the server's VAD closed a turn; it is mid-transcription

    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    // Our commit found nothing new, but turn B is still being transcribed.
    leg1.emit(commitEmpty);
    await flushMicro();
    expect(leg1.closed).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    leg1.emit(completed('B', 'old leg turn'));
    await flushMicro();

    expect(session.utterances().map((u) => u.itemId)).toContain('L1:B');
    expect(leg1.closed).toBe(true);
    expect(leg2.closed).toBe(false);
  });

  it('forwards capture-state events', async () => {
    const onCaptureState = jest.fn();
    const remove = jest.fn();
    (addCaptureStateListener as jest.Mock).mockReturnValue({ remove });
    const { session, leg1 } = await boot({ onCaptureState });

    const calls = (addCaptureStateListener as jest.Mock).mock.calls;
    const listener = calls[calls.length - 1][0] as (event: {
      state: 'capturing' | 'interrupted';
      reason: string;
    }) => void;
    listener({ state: 'interrupted', reason: 'interruption' });
    expect(onCaptureState).toHaveBeenLastCalledWith({ capturing: false, reason: 'interruption' });
    listener({ state: 'capturing', reason: 'interruptionEnded' });
    expect(onCaptureState).toHaveBeenLastCalledWith({
      capturing: true,
      reason: 'interruptionEnded',
    });

    const stopped = session.stop();
    expect(remove).toHaveBeenCalledTimes(1);
    leg1.emit(commitEmpty);
    await stopped;
  });

  it('counts captured and dropped audio', async () => {
    // sampleRate 100 → 200 bytes a second; the outage buffer holds 4000 bytes.
    const { session, leg1 } = await boot({}, { sampleRate: 100 });

    emitFrame(new Array(200).fill(1));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(session.capturedMs()).toBe(1000);
    expect(session.droppedMs()).toBe(0);

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // the replacement leg is connecting, not open
    for (let i = 0; i < 10; i++) emitFrame(new Array(1000).fill(2));

    expect(session.capturedMs()).toBe(51_000);
    expect(session.droppedMs()).toBe(30_000); // six 1000-byte frames fell off the front
  });

  it("forgets a dead leg's unfinished turn so a later stop does not wait", async () => {
    const { session, leg1 } = await boot();
    ageLeg();
    leg1.emit(committed('X')); // the leg dies before X is transcribed
    leg1.serverClose(1006);
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    const progress = track(session.stop());
    leg2.emit(commitEmpty);
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(leg2.closed).toBe(true);
  });

  it('counts audio as dropped when the send fails', async () => {
    // sampleRate 100 → 200 bytes a second.
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    leg1.send = (): void => {
      throw new Error('socket gone');
    };

    emitFrame(new Array(200).fill(3));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    expect(session.capturedMs()).toBe(1000);
    expect(session.droppedMs()).toBe(1000);
  });
});

describe('startRealtimeMeetingWs — dropped audio windows', () => {
  // sampleRate 100 → 200 bytes a second, so a 200-byte frame is 1000 ms of capture;
  // the outage buffer holds 4000 bytes (20 s).
  const SECOND = new Array(200).fill(4);

  it('reports the stretch a long outage dropped, on the capture clock', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(SECOND); // 0–1000 ms reaches leg 1
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    // Leg 1 transcribes everything it was sent, so its death loses nothing.
    leg1.emit(speechStarted('a', 0));
    leg1.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 1000 });
    leg1.emit(completed('a', 'first second'));

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // the replacement leg is connecting, not open
    for (let i = 0; i < 60; i++) emitFrame(SECOND); // 60 s offline: 1000–61000 ms

    const leg2 = lastLeg();
    leg2.open();
    await flushMicro(); // the 20 s still in the buffer (41000–61000 ms) reaches leg 2

    // 40 one-second frames fell off the front: 1000–41000 ms, i.e. 60 s minus the 20 s buffer.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 41_000 }]);
    expect(leg2.appendedBytes()).toBe(4000);
  });

  it('reports nothing for a meeting without drops', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    for (let i = 0; i < 5; i++) {
      emitFrame(SECOND);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    }
    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;

    expect(session.droppedWindows()).toEqual([]);
  });

  it('reports audio abandoned in the ring when stop comes during a reconnect', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(SECOND); // 0–1000 ms reaches leg 1
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // the replacement leg is connecting, not open
    for (let i = 0; i < 8; i++) emitFrame(SECOND); // 8 s held in the buffer: 1000–9000 ms

    await session.stop();

    // 1000–9000 ms abandoned in the ring, plus 0–1000 ms leg 1 was sent but never transcribed
    // before it died; the two touch and merge.
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 9000 }]);
    expect(session.droppedMs()).toBe(0); // droppedMs still counts only evictions and failed sends
  });

  it('records the span a failed send lost', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(SECOND); // 0–1000 ms reaches leg 1
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    leg1.send = (): void => {
      throw new Error('socket gone');
    };

    emitFrame(SECOND); // 1000–2000 ms
    emitFrame(SECOND); // 2000–3000 ms; the first replay send throws
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 3000, replayTail: true }]);
  });

  it('excludes pre-roll and already sent speech when the last replay frame fails', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    for (let i = 0; i < 23; i++) {
      emitFrame(new Array(20).fill(0));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    // The first send contains 300 ms of pre-roll and 700 ms of speech.
    const send = leg1.send.bind(leg1);
    jest
      .spyOn(leg1, 'send')
      .mockImplementationOnce(send)
      .mockImplementationOnce(() => {
        throw new Error('socket gone');
      });
    emitFrame(SECOND);
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    expect(session.droppedMs()).toBe(300);
    expect(session.droppedWindows()).toEqual([{ startMs: 3000, endMs: 3300, replayTail: true }]);
  });

  it('passes the recording file to the mic', async () => {
    const recordingUri = 'file:///documents/meeting-note-1.wav';
    await boot({}, { recordingUri });

    expect(LivePCMStreaming.start).toHaveBeenCalledWith(24000, { recordingUri });
  });

  it('starts the mic with only the sample rate when there is no recording file', async () => {
    await boot();

    expect(LivePCMStreaming.start).toHaveBeenCalledWith(24000, undefined);
  });
});

describe('startRealtimeMeetingWs — audio a dead leg never transcribed', () => {
  // sampleRate 100 → 200 bytes a second, so a 200-byte frame is 1000 ms of capture.
  const SECOND = new Array(200).fill(5);

  async function sendSeconds(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      emitFrame(SECOND);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    }
  }

  function completeTurn(leg: FakeWebSocket, itemId: string, startMs: number, endMs: number): void {
    leg.emit(speechStarted(itemId, startMs));
    leg.emit(speechStopped(itemId, endMs));
    leg.emit(completed(itemId, `turn ${itemId}`));
  }

  it('reports what a leg that dies mid-turn was sent after its last completed turn', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(1); // 0–1000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 0 + 1000 = 1000 ms
    await sendSeconds(2); // 1000–3000 ms sent
    leg1.emit(committed('b')); // a turn the server never finishes

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    // Sent up to 3000 ms, transcribed up to 1000 ms.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 3000 }]);
  });

  it("starts a reconnected leg's lost stretch at its offset when it completed nothing", async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(1); // 0–1000 ms to leg 1
    completeTurn(leg1, 'a', 0, 1000); // leg 1 transcribed all it was sent: no window
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open(); // the ring is empty, so leg 2's offset is 1000 ms
    await flushMicro();
    await sendSeconds(1); // 1000–2000 ms to leg 2

    ageLeg();
    leg2.serverClose(1006);
    await flushMicro();

    // Leg 2: transcribed up to its offset (1000 ms), sent up to 2000 ms.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
  });

  it('reports only what a leg was sent after its last completed turn when it closes', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1500); // transcribed up to 1500 ms

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    // The last 500 ms sent (1500–2000 ms) never came back as text.
    expect(session.droppedWindows()).toEqual([{ startMs: 1500, endMs: 2000 }]);
  });

  it('reports the unfinished tail when the stop drain times out', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms

    const stopped = session.stop();
    leg1.emit(committed('last')); // the last turn is committed but never transcribed
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
    await stopped;

    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
  });

  it('reports nothing when the stop drain completes', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000);

    const stopped = session.stop();
    leg1.emit(committed('last'));
    leg1.emit(completed('last', 'final words')); // the drain finishes cleanly
    await stopped;

    expect(session.droppedWindows()).toEqual([]);
  });

  it('reports nothing for a rotation whose old leg drains cleanly', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(1); // 0–1000 ms sent, no turn completed

    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);
    leg1.emit(commitEmpty); // the old leg had nothing left: a clean drain
    await flushMicro();
    expect(leg1.closed).toBe(true);

    expect(session.droppedWindows()).toEqual([]);
  });

  it('judges a retired leg by its own turns, not a new leg still transcribing', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(1); // 0–1000 ms to leg 1, no turn completed yet

    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open(); // leg 1 is committed with everything it was sent (up to 1000 ms)
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);
    leg1.emit(committed('m')); // the server answers leg 1's commit
    leg2.emit(committed('n')); // the new leg has a turn of its own in flight
    leg1.emit(completed('m', 'old leg last words')); // leg 1's commit turn comes back
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS); // n holds the drain to its timeout
    await flushMicro();

    expect(leg1.closed).toBe(true);
    // Leg 1 saw the reply and has none of its own turns pending: it lost nothing.
    expect(session.droppedWindows()).toEqual([]);
  });

  it("keeps a pending VAD turn's audio when the commit turn completes and the drain times out", async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800));
    leg1.emit(committed('v')); // a VAD turn (1000–1800 ms) that never comes back

    const stopped = session.stop(); // the commit is sent with the leg sent up to 2000 ms
    leg1.emit(committed('m'));
    leg1.emit(completed('m', 'last words')); // a commit turn carries no end time
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS); // v holds the drain: unclean
    await stopped;

    // The commit credit stops at v's start (1000 ms), so the leg loses 1000–2000 ms, and v's
    // own span (1000–1800 ms) is recorded before it is forgotten; together, 1000–2000 ms.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
  });

  it('extends the commit credit once a pending VAD turn completes during the drain', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000);
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800));
    leg1.emit(committed('v'));

    const progress = track(session.stop());
    leg1.emit(committed('m'));
    leg1.emit(completed('m', 'last words')); // credit held at v's start, 1000 ms
    await flushMicro();
    expect(progress.done()).toBe(false); // v is still pending
    leg1.emit(completed('v', 'vad words')); // v returns: credit extends to 2000 ms, drain clean
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(session.droppedWindows()).toEqual([]);
  });

  it("waits for our commit's own reply, not a VAD turn that lands just after the commit", async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800));

    const progress = track(session.stop()); // our commit is sent
    leg1.emit(committed('v')); // VAD's commit of a turn it started: not our reply
    leg1.emit(completed('v', 'vad words'));
    await flushMicro();
    expect(progress.done()).toBe(false);
    expect(leg1.closed).toBe(false);

    leg1.emit(committed('m')); // our commit's reply: no speech_started was seen for m
    leg1.emit(completed('m', 'last words'));
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(leg1.closed).toBe(true);
    expect(session.droppedWindows()).toEqual([]);
  });

  it('settles on the committed turn our commit cut short mid-speech', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    leg1.emit(speechStarted('m', 1000)); // still being spoken: no speech_stopped

    const progress = track(session.stop()); // our commit is sent mid-speech
    leg1.emit(committed('m')); // the server reuses the id it announced at speech_started
    await flushMicro();
    expect(progress.done()).toBe(false); // m is still being transcribed
    expect(leg1.closed).toBe(false);

    leg1.emit(completed('m', 'last words'));
    await flushMicro();

    // Settled on m itself, without waiting out STOP_FLUSH_TIMEOUT_MS, and m (no end time,
    // our commit's turn) credits everything sent before the commit: nothing lost.
    expect(progress.done()).toBe(true);
    expect(leg1.closed).toBe(true);
    expect(session.droppedWindows()).toEqual([]);
  });

  it('does not settle on a VAD turn that had already stopped before our commit', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800)); // VAD closed v before our commit

    const progress = track(session.stop());
    leg1.emit(committed('v')); // VAD's own commit, not our reply
    leg1.emit(completed('v', 'vad words'));
    await flushMicro();
    expect(progress.done()).toBe(false);
    expect(leg1.closed).toBe(false);

    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
    await flushMicro();

    // No reply ever came: the drain ran to its timeout and the leg counts as lost from v's
    // end (1800 ms) to what was sent (2000 ms).
    expect(progress.done()).toBe(true);
    expect(session.droppedWindows()).toEqual([{ startMs: 1800, endMs: 2000 }]);
  });

  it('records a failed turn by its own span even when the leg drains clean afterwards', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(3); // 0–3000 ms sent
    leg1.emit(speechStarted('f', 500));
    leg1.emit(speechStopped('f', 1500));
    leg1.emit(committed('f'));
    leg1.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'f' });
    completeTurn(leg1, 'g', 1500, 3000); // a later turn moves transcribed past f, to 3000 ms

    const stopped = session.stop();
    leg1.emit(commitEmpty); // nothing pending: a clean drain
    await stopped;

    // f's audio, 500–1500 ms (offset 0), never came back as text.
    expect(session.droppedWindows()).toEqual([{ startMs: 500, endMs: 1500 }]);
  });

  it('records a failed turn with only its start known from that start to what was sent', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms
    leg1.emit(speechStarted('f', 1200)); // no speech_stopped: the end is unknown
    leg1.emit(committed('f'));
    leg1.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'f' });

    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;

    // f's start (1200 ms) to sent (2000 ms), not the leg-level 1000–2000 ms.
    expect(session.droppedWindows()).toEqual([{ startMs: 1200, endMs: 2000 }]);
  });

  it('records a failed turn without timing from the last completed turn to what was sent', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms
    leg1.emit(committed('x'));
    leg1.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'x' });

    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;

    // No timing for x: transcribed (1000 ms) to sent (2000 ms) at the moment it failed.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
  });

  it('records the audio still in the ring when a refused token ends the session', async () => {
    const callbacks = { onError: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { sampleRate: 100 });
    await sendSeconds(1); // 0–1000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // leg 1 transcribed everything: no leg window
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );

    ageLeg();
    leg1.serverClose(1006);
    // Captured before the reconnect's token request is refused: 1000–4000 ms in the ring.
    for (let i = 0; i < 3; i++) emitFrame(SECOND);
    await flushMicro();

    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 4000 }]);
  });
});

describe('startRealtimeMeetingWs — timestamps across legs', () => {
  // sampleRate 100 → 200 bytes a second, so 1000 bytes are 5 s of captured audio.
  it('stamps a reconnected leg from where its audio sits in the capture', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(new Array(1000).fill(1));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10); // all 5 s reach leg one
    leg1.emit(speechStarted('a', 1_000));
    leg1.emit(completed('a', 'first'));

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro(); // the replacement leg is connecting
    emitFrame(new Array(400).fill(2)); // 2 s held in the buffer for the new leg
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    // Leg two's clock starts at captured 5 s, the first byte it was sent.
    leg2.emit(speechStarted('b', 500));
    leg2.emit(completed('b', 'second'));
    expect(session.utterances().map((u) => u.startMs)).toEqual([1_000, 5_500]);
  });

  it('stamps a rotated leg from where its audio sits in the capture, not by wall clock', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(new Array(1000).fill(1));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    leg1.emit(speechStarted('a', 1_000));
    leg1.emit(completed('a', 'first'));

    await advanceToRotation();
    await flushMicro(); // the new leg is connecting; the old one still takes audio
    emitFrame(new Array(200).fill(2)); // 1 s not yet flushed when the legs swap
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    leg2.emit(speechStarted('b', 300));
    leg2.emit(completed('b', 'second'));
    expect(session.utterances().map((u) => u.startMs)).toEqual([1_000, 5_300]);
  });
});

describe('startRealtimeMeetingWs — closes past the rotation age', () => {
  it('wakes a delayed rotation only when connectivity returns', async () => {
    const remove = jest.fn();
    (Network.addNetworkStateListener as jest.Mock).mockReturnValue({ remove });
    const { session, leg1 } = await boot();
    jest.setSystemTime(Date.now() + 55 * 60_000);
    leg1.serverClose(1006);
    await flushMicro();
    expect(remove).toHaveBeenCalledTimes(1);
    const replacement = lastLeg();
    replacement.open();
    await flushMicro();
    replacement.serverClose(1006);
    await flushMicro();
    const online = { isConnected: true, isInternetReachable: true };
    emitNetworkState(online);
    await flushMicro();
    expect(lastLeg()).toBe(replacement);
    emitNetworkState({ isConnected: false });
    emitNetworkState(online);
    await flushMicro();
    expect(lastLeg()).not.toBe(replacement);
    expect(Network.addNetworkStateListener).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
    await session.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('backs off when every new leg is closed at once after 55 minutes', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const { session } = await boot();
    await advanceToRotation();
    await flushMicro();
    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();
    // Past the rotate-on-close threshold, and leg two has lived long enough.
    jest.advanceTimersByTime(5 * 60 * 1000);
    (api.post as jest.Mock).mockClear();

    leg2.serverClose(1006);
    await flushMicro();
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);

    for (const [index, waitMs] of [500, 1_000, 2_000].entries()) {
      const leg = lastLeg();
      leg.open();
      await flushMicro();
      leg.serverClose(1006);
      await flushMicro();
      await jest.advanceTimersByTimeAsync(waitMs - 1);
      await flushMicro();
      expect(api.post as jest.Mock).toHaveBeenCalledTimes(index + 1);
      await jest.advanceTimersByTimeAsync(1);
      await flushMicro();
      expect(api.post as jest.Mock).toHaveBeenCalledTimes(index + 2);
    }

    // Stop during the next wait: nothing more is fetched or opened.
    const leg = lastLeg();
    leg.open();
    await flushMicro();
    leg.serverClose(1006);
    await flushMicro();
    const sockets = FakeWebSocket.instances.length;
    await session.stop();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(4);
    expect(FakeWebSocket.instances.length).toBe(sockets);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('startRealtimeMeetingWs — word limit on reconnect', () => {
  it('ends the session when the token endpoint answers 429', async () => {
    const callbacks = { onError: jest.fn(), onClose: jest.fn() };
    const { leg1 } = await boot(callbacks);

    (api.post as jest.Mock)
      .mockClear()
      .mockRejectedValue(Object.assign(new Error('Too Many Requests'), { status: 429 }));
    leg1.serverClose(1006);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  });
});

describe('startRealtimeMeetingWs — a meeting that starts offline', () => {
  // sampleRate 100 → 200 bytes a second, so a 200-byte frame is 1000 ms of capture;
  // the outage buffer holds 4000 bytes (20 s).
  const SECOND = new Array(200).fill(6);
  const recordingUri = 'file:///documents/meeting-7.wav';

  it('records to the file and reports the whole capture as dropped when it never connects', async () => {
    (api.post as jest.Mock).mockRejectedValue(new Error('Network request failed'));
    const callbacks = { onReconnecting: jest.fn(), onError: jest.fn(), onClose: jest.fn() };

    const session = await startRealtimeMeetingWs({ sampleRate: 100, recordingUri }, callbacks, {
      wsFactory,
    });
    await flushMicro();

    expect(LivePCMStreaming.start).toHaveBeenCalledWith(100, { recordingUri });
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 30; i++) emitFrame(SECOND); // 30 s with no socket
    await jest.advanceTimersByTimeAsync(40_000); // the loop keeps trying; nothing ends the session
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    expect(callbacks.onClose).not.toHaveBeenCalled();

    await session.stop();

    expect(session.capturedMs()).toBe(30_000);
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 30_000, replayTail: true }]);
    expect(session.utterances()).toEqual([]);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('waits for the network before asking for a token', async () => {
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({ isConnected: false });

    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await jest.advanceTimersByTimeAsync(20_000);

    expect(LivePCMStreaming.start).toHaveBeenCalledTimes(1);
    expect(api.post).not.toHaveBeenCalled();
    await session.stop();
  });

  it('treats a first leg that never opens as the first outage', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn(), onClose: jest.fn() };
    const session = await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
    await flushMicro();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 1);
    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2000); // the retry's backoff
    expect(FakeWebSocket.instances).toHaveLength(2);
    lastLeg().open();
    await flushMicro();

    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
    expect(callbacks.onClose).not.toHaveBeenCalled();
    const stopped = session.stop();
    lastLeg().emit(commitEmpty);
    await stopped;
  });

  it('keeps recording when the first token is refused for a reason other than policy', async () => {
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );
    const callbacks = {
      onStreamEnded: jest.fn(),
      onError: jest.fn(),
      onClose: jest.fn(),
      onReconnecting: jest.fn(),
    };

    const session = await startRealtimeMeetingWs({ sampleRate: 100, recordingUri }, callbacks, {
      wsFactory,
    });
    await flushMicro();
    for (let i = 0; i < 5; i++) emitFrame(SECOND);
    await jest.advanceTimersByTimeAsync(60_000);
    await flushMicro();

    // A 4xx is deterministic: it is not retried and it is not an outage.
    expect(api.post as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callbacks.onReconnecting).not.toHaveBeenCalled();
    expect(callbacks.onStreamEnded).toHaveBeenCalledTimes(1);
    expect(callbacks.onStreamEnded).toHaveBeenCalledWith({
      error: expect.objectContaining({ message: 'Forbidden' }),
      capturing: true,
      refusedStart: false,
    });
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    expect(releaseCaptureLease).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);

    await session.stop();

    // Never streamed: the whole capture is read from the file.
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 5000, replayTail: true }]);
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
  });

  it('connects later with the leg on the capture clock', async () => {
    (api.post as jest.Mock).mockRejectedValueOnce(new Error('Network request failed'));
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const session = await startRealtimeMeetingWs({ sampleRate: 100, recordingUri }, callbacks, {
      wsFactory,
    });
    await flushMicro();
    for (let i = 0; i < 25; i++) emitFrame(SECOND); // 25 s before any socket: 5 s fall off the buffer

    await jest.advanceTimersByTimeAsync(1000); // the first retry asks for a token again
    await flushMicro();
    const leg = lastLeg();
    leg.open();
    await flushMicro();

    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
    // The 20 s still buffered (5000–25000 ms) reach the leg, whose clock therefore starts at 5 s.
    expect(leg.appendedBytes()).toBe(4000);
    leg.emit({
      type: 'input_audio_buffer.speech_started',
      item_id: 'a',
      audio_start_ms: 1_000,
    });
    leg.emit(completed('a', 'hello'));
    expect(session.utterances().map((u) => u.startMs)).toEqual([6_000]);
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 5_000, replayTail: true }]);

    // From here it is an ordinary session: new audio goes straight to the leg.
    emitFrame(SECOND);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg.appendedBytes()).toBe(4200);
    const stopped = session.stop();
    leg.emit(commitEmpty);
    await stopped;
  });

  it('opens the first leg without reporting a reconnect when the network is fine', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { session, leg1 } = await boot(callbacks, { recordingUri });
    await flushMicro();

    emitFrame([1, 2, 3, 4]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    expect(leg1.appendedBytes()).toBe(4);
    expect(callbacks.onReconnecting).not.toHaveBeenCalled();
    expect(callbacks.onReconnected).not.toHaveBeenCalled();
    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;
  });

  it('reports its first connection only once the first leg is open, and only once', async () => {
    const callbacks = { onConnected: jest.fn(), onReconnecting: jest.fn() };
    const session = await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
    await flushMicro();
    // The session is already returned (Stop works), but no socket is open yet.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(callbacks.onConnected).not.toHaveBeenCalled();

    const leg1 = lastLeg();
    leg1.open();
    await flushMicro();
    expect(callbacks.onConnected).toHaveBeenCalledTimes(1);

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    lastLeg().open();
    await flushMicro();
    // A later reconnect is not a first connection.
    expect(callbacks.onConnected).toHaveBeenCalledTimes(1);
    const stopped = session.stop();
    lastLeg().emit(commitEmpty);
    await stopped;
  });

  it('never reports a connection when the first leg never opens', async () => {
    (api.post as jest.Mock).mockRejectedValue(new Error('Network request failed'));
    const callbacks = { onConnected: jest.fn() };
    const session = await startRealtimeMeetingWs({ recordingUri }, callbacks, { wsFactory });
    await jest.advanceTimersByTimeAsync(20_000);
    expect(callbacks.onConnected).not.toHaveBeenCalled();
    await session.stop();
  });

  it('reports the first connection before returning a session without a recording file', async () => {
    const callbacks = { onConnected: jest.fn() };
    const { session, leg1 } = await boot(callbacks);
    expect(callbacks.onConnected).toHaveBeenCalledTimes(1);
    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;
  });

  it('keeps the token-first start when there is no recording file', async () => {
    (api.post as jest.Mock).mockRejectedValue(new Error('Network request failed'));

    await expect(startRealtimeMeetingWs({}, {}, { wsFactory })).rejects.toThrow(
      'Network request failed',
    );
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
  });
});

describe("startRealtimeMeetingWs — timing for our own commit's turn", () => {
  // sampleRate 100 → 200 bytes a second, so a 200-byte frame is 1000 ms of capture.
  const SECOND = new Array(200).fill(6);
  const DEBUG_ROTATION_MS = 120_000;

  async function sendSeconds(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      emitFrame(SECOND);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    }
  }

  function completeTurn(leg: FakeWebSocket, itemId: string, startMs: number, endMs: number): void {
    leg.emit(speechStarted(itemId, startMs));
    leg.emit(speechStopped(itemId, endMs));
    leg.emit(completed(itemId, `turn ${itemId}`));
  }

  /** Cross the debug rotation seam and open the new leg; the old one is committed. */
  async function rotate(): Promise<FakeWebSocket> {
    jest.advanceTimersByTime(DEBUG_ROTATION_MS - 1);
    await jest.advanceTimersByTimeAsync(1);
    await flushMicro();
    const leg = lastLeg();
    leg.open();
    await flushMicro();
    return leg;
  }

  beforeEach(() => setDebugRotationMs(DEBUG_ROTATION_MS));
  afterEach(() => setDebugRotationMs(null));

  it('times the turn a Stop commit cut off, after the last turn and within what the leg was sent', async () => {
    const onUtterance = jest.fn();
    const { session, leg1 } = await boot({ onUtterance }, { sampleRate: 100 });
    await sendSeconds(3); // 0–3000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms; speech keeps running

    const stopped = session.stop(); // the commit goes out with the leg sent up to 3000 ms
    leg1.emit(committed('m')); // no speech_started or speech_stopped for our commit's turn
    leg1.emit(completed('m', 'cut off at stop'));
    await stopped;

    expect(session.droppedWindows()).toEqual([]);
    // An estimate from what was sent, which the speaker pass must not split by.
    const expected = {
      itemId: 'L1:m',
      text: 'cut off at stop',
      startMs: 1000,
      endMs: 3000,
      timingEstimated: true,
    };
    expect(onUtterance).toHaveBeenLastCalledWith(expected);
    expect(session.utterances()).toEqual([
      { itemId: 'L1:a', text: 'turn a', startMs: 0, endMs: 1000 },
      expected,
    ]);
  });

  it('keeps the VAD start of a turn a Stop commit cut short mid-speech', async () => {
    const onUtterance = jest.fn();
    const { session, leg1 } = await boot({ onUtterance }, { sampleRate: 100 });
    await sendSeconds(3); // 0–3000 ms sent
    completeTurn(leg1, 'a', 0, 1000);
    leg1.emit(speechStarted('m', 1500)); // still being spoken: no speech_stopped

    const stopped = session.stop();
    leg1.emit(committed('m'));
    leg1.emit(completed('m', 'mid sentence'));
    await stopped;

    expect(session.droppedWindows()).toEqual([]);
    expect(onUtterance).toHaveBeenLastCalledWith(
      expect.objectContaining({ itemId: 'L1:m', startMs: 1500, endMs: 3000 }),
    );
    expect(session.utterances()[1]).toMatchObject({ startMs: 1500, endMs: 3000 });
  });

  it('starts the commit turn after a VAD turn still being transcribed, losing the same audio as before', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms sent
    completeTurn(leg1, 'a', 0, 1000); // transcribed up to 1000 ms
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800));
    leg1.emit(committed('v')); // a VAD turn (1000–1800 ms) that never comes back

    const stopped = session.stop();
    leg1.emit(committed('m'));
    leg1.emit(completed('m', 'last words'));
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS); // v holds the drain: unclean
    await stopped;

    // The same windows as with no timing added: the credit still stops at v's start.
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
    // v's audio came before ours, so the commit's turn starts at v's end, not at 1000 ms.
    expect(session.utterances()[1]).toMatchObject({ itemId: 'L1:m', startMs: 1800, endMs: 2000 });
  });

  it('extends the credit as before when the pending VAD turn completes after the commit turn', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2);
    completeTurn(leg1, 'a', 0, 1000);
    leg1.emit(speechStarted('v', 1000));
    leg1.emit(speechStopped('v', 1800));
    leg1.emit(committed('v'));

    const progress = track(session.stop());
    leg1.emit(committed('m'));
    leg1.emit(completed('m', 'last words'));
    await flushMicro();
    expect(progress.done()).toBe(false); // v is still pending: the credit is held at 1000 ms
    leg1.emit(completed('v', 'vad words'));
    await flushMicro();

    expect(progress.done()).toBe(true);
    expect(session.droppedWindows()).toEqual([]);
    expect(session.utterances().map((u) => [u.itemId, u.startMs, u.endMs])).toEqual([
      ['L1:a', 0, 1000],
      ['L1:m', 1800, 2000],
      ['L1:v', 1000, 1800], // a VAD turn's own timing, untouched
    ]);
  });

  it("times a rotation commit's turn on the capture clock, from the leg's offset", async () => {
    const onUtterance = jest.fn();
    const { session, leg1 } = await boot({ onUtterance }, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms to leg 1
    completeTurn(leg1, 'a', 0, 2000);
    const leg2 = await rotate(); // leg 2's clock starts at captured 2000 ms
    leg1.emit(commitEmpty); // leg 1 had nothing left

    await sendSeconds(2); // 2000–4000 ms to leg 2, speech running the whole time
    const leg3 = await rotate(); // leg 2 is committed with 4000 ms sent
    leg2.emit(committed('m'));
    leg2.emit(completed('m', 'across the seam'));
    await flushMicro();
    expect(leg2.closed).toBe(true);

    const stopped = session.stop();
    leg3.emit(commitEmpty);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
    // From where leg 2's audio starts in the capture (2000 ms), not its own clock's 0.
    expect(onUtterance).toHaveBeenLastCalledWith(
      expect.objectContaining({ itemId: 'L2:m', startMs: 2000, endMs: 4000 }),
    );
  });

  it("starts a rotation commit's turn at the leg's last VAD turn, offset onto the capture clock", async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms to leg 1
    completeTurn(leg1, 'a', 0, 2000);
    const leg2 = await rotate(); // offset 2000 ms
    leg1.emit(commitEmpty);

    await sendSeconds(1); // 2000–3000 ms to leg 2
    completeTurn(leg2, 'b', 200, 600); // leg 2's clock: 2200–2600 ms captured
    await sendSeconds(1); // 3000–4000 ms to leg 2
    const leg3 = await rotate();
    leg2.emit(committed('m'));
    leg2.emit(completed('m', 'across the seam'));
    await flushMicro();

    const stopped = session.stop();
    leg3.emit(commitEmpty);
    await stopped;

    expect(session.droppedWindows()).toEqual([]);
    expect(session.utterances().map((u) => [u.itemId, u.startMs, u.endMs])).toEqual([
      ['L1:a', 0, 2000],
      ['L2:b', 2200, 2600],
      ['L2:m', 2600, 4000],
    ]);
  });

  it('leaves a turn without timing alone on a leg that was never committed', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2);
    leg1.emit(committed('x'));
    leg1.emit(completed('x', 'no timing')); // no VAD timing and no commit of ours

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();

    expect(session.utterances()).toEqual([
      { itemId: 'L1:x', text: 'no timing', startMs: null, endMs: null },
    ]);
    // As before: a turn with no end never moved the transcribed mark, so the leg's death
    // loses everything it was sent.
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 2000 }]);
  });

  it('skips manual commit on pure silent trailing PCM after a VAD commit without marking dropped audio', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2); // 0–2000 ms audible speech
    leg1.emit(speechStarted('a', 0));
    leg1.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 2000 });
    leg1.emit(committed('a'));

    // 2 seconds of pure digital silence (2000–4000 ms) flushed after the VAD commit.
    emitFrame(new Array(400).fill(0));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    const stopping = session.stop();
    await flushMicro();
    expect(leg1.didCommit()).toBe(false);
    // Socket stays open until the pending VAD turn finishes transcribing.
    expect(leg1.closed).toBe(false);

    leg1.emit(completed('a', 'clean speech'));
    await stopping;

    expect(leg1.closed).toBe(true);
    expect(session.droppedWindows()).toEqual([]);
    expect(session.utterances().map((u) => u.text)).toEqual(['clean speech']);
  });

  it('commits a word sent between the server cutting a turn and its commit arriving', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    await sendSeconds(2);
    leg1.emit(speechStarted('a', 0));
    leg1.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 2000 });
    // Audible audio goes out before the server's commit for the turn arrives.
    await sendSeconds(1);
    leg1.emit(committed('a'));
    emitFrame(new Array(100).fill(0));
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    const stopping = session.stop();
    await flushMicro();
    expect(leg1.didCommit()).toBe(true);

    leg1.emit(completed('a', 'first turn'));
    leg1.emit(committed('b'));
    leg1.emit(completed('b', 'last word'));
    await stopping;
    expect(session.utterances().map((u) => u.text)).toEqual(['first turn', 'last word']);
  });

  it('prunes old conversation items after 3 completed turns and forwards avgLogprob', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    for (let i = 1; i <= 5; i++) {
      leg1.emit({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: `t${i}`,
        transcript: `turn ${i}`,
        logprobs: [{ logprob: -0.2 }, { logprob: -0.4 }],
      });
    }
    const deletes = leg1.sent
      .map((raw) => JSON.parse(raw) as { type: string; item_id?: string })
      .filter((msg) => msg.type === 'conversation.item.delete')
      .map((msg) => msg.item_id);
    expect(deletes).toEqual(['t1', 't2']);
    expect(session.utterances()[0].avgLogprob).toBeCloseTo(-0.3, 5);
    const stopping = session.stop();
    await flushMicro();
    leg1.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty' } });
    await stopping;
  });

  it('suppresses long silence after hangover and preserves exact capture timestamps when speech resumes', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 100 });
    // 1 s speech (0..1000 ms)
    await sendSeconds(1);
    const sendsAfterSpeech = leg1.sent.length;

    // 5 s of silence in 1 s chunks (1000..6000 ms): first 2 s stay in hangover,
    // remaining 3 s are suppressed (no extra append frames sent).
    for (let i = 0; i < 5; i++) {
      emitFrame(new Array(200).fill(0));
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    }
    const sendsAfterSilence = leg1.sent.length;
    expect(sendsAfterSilence).toBe(sendsAfterSpeech + 2);

    // Speech resumes at capture 6000..7000 ms; the pre-roll and the speech go out in the same
    // flush, a second to a message.
    await sendSeconds(1);
    expect(leg1.sent.length).toBe(sendsAfterSilence + 2);

    // Server reports speech_started at leg offset 3000 ms (right after the 3 s sent
    // before suppression), which must map to capture 5000 ms (6000 ms minus the 1 s pre-roll chunk).
    leg1.emit(speechStarted('resumed', 3000));
    leg1.emit({
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'resumed',
      audio_end_ms: 4000,
    });
    leg1.emit(committed('resumed'));
    leg1.emit(completed('resumed', 'back again'));

    const stopping = session.stop();
    await flushMicro();
    leg1.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty' } });
    await stopping;

    const resumed = session.utterances().find((u) => u.text === 'back again');
    expect(resumed).toBeDefined();
    expect(resumed?.startMs).toBe(5000);
    expect(resumed?.endMs).toBe(6000);
  });
});

describe('startRealtimeMeetingWs — reconnect backoff', () => {
  const tokenCalls = (): number => (api.post as jest.Mock).mock.calls.length;
  const online = { isConnected: true, isInternetReachable: true };
  const offline = { isConnected: false, isInternetReachable: false };
  const recordingUri = 'file:///documents/meeting-7.wav';

  function holdNextPoll(): (state: typeof online) => void {
    let finish!: (state: typeof online) => void;
    (Network.getNetworkStateAsync as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    return finish;
  }

  /** A live meeting whose leg dropped while offline, sitting in the backoff's 15 s steps. */
  async function offlineInBackoff(): ReturnType<typeof boot> {
    const { session, leg1 } = await boot();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(offline);
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    // 1 + 2 + 4 + 8 s at most, then 15 s a step.
    await jest.advanceTimersByTimeAsync(20_000);
    await flushMicro();
    expect(lastLeg()).toBe(leg1);
    return { session, leg1 };
  }

  it('retries as soon as the network listener reports a connection, not a backoff later', async () => {
    const { leg1 } = await offlineInBackoff();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(online);

    emitNetworkState(online);
    await flushMicro();

    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    await flushMicro();
    emitFrame([5, 5]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(leg2.appendedBytes()).toBe(2);
  });

  it('listens during the close decision and ignores a superseded offline sample', async () => {
    const { session, leg1 } = await boot();
    const finishPoll = holdNextPoll();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(offline);
    ageLeg();
    leg1.serverClose(1006);
    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    expect(Network.addNetworkStateListener).toHaveBeenCalledTimes(1);
    finishPoll(offline);
    const replacement = lastLeg();
    replacement.open();
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    const stopping = session.stop();
    replacement.emit(commitEmpty);
    await stopping;
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['close', 'early'])('cancels a pending %s poll at Stop', async (phase) => {
    const { session, leg1 } = await boot();
    const poll = Network.getNetworkStateAsync as jest.Mock;
    const remove = jest.fn();
    (Network.addNetworkStateListener as jest.Mock).mockReturnValue({ remove });
    if (phase === 'early') poll.mockResolvedValueOnce(offline);
    const finishPoll = holdNextPoll();
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    if (phase === 'early') emitNetworkState(online);
    await flushMicro();
    expect(poll).toHaveBeenCalledTimes(phase === 'early' ? 2 : 1);
    await session.stop();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    finishPoll(online);
    emitNetworkState(online);
    await jest.advanceTimersByTimeAsync(15_000);
    expect(tokenCalls()).toBe(1);
    expect(lastLeg()).toBe(leg1);
  });

  it('uses a network return during a pending poll and ignores its late offline result', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    const poll = Network.getNetworkStateAsync as jest.Mock;
    poll.mockResolvedValueOnce(offline);
    const finishPoll = holdNextPoll();
    (api.post as jest.Mock).mockRejectedValue(Object.assign(new Error('Busy'), { status: 503 }));
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledTimes(2);

    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(1);
    finishPoll(offline);
    await flushMicro();
    emitNetworkState(online);
    await jest.advanceTimersByTimeAsync(1_999);
    expect(tokenCalls()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toBe(2);
    await session.stop();
  });

  it('keeps the jittered deadline while an early reachability check is pending', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const poll = Network.getNetworkStateAsync as jest.Mock;
    poll.mockResolvedValueOnce(offline);
    const finishEarly = holdNextPoll();
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await jest.advanceTimersByTimeAsync(700);
    emitNetworkState(online);
    await flushMicro();
    expect(poll).toHaveBeenCalledTimes(2);
    emitNetworkState(online);
    await jest.advanceTimersByTimeAsync(49);
    expect(tokenCalls()).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toBe(1);

    finishEarly(online);
    await flushMicro();
    expect(tokenCalls()).toBe(1);
    await session.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not re-arm repeated online events when an early poll still reports offline', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    const poll = Network.getNetworkStateAsync as jest.Mock;
    poll.mockResolvedValueOnce(offline).mockResolvedValueOnce(offline);
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await flushMicro();
    emitNetworkState(online);
    await flushMicro();
    emitNetworkState(online);
    await jest.advanceTimersByTimeAsync(999);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(tokenCalls()).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toBe(1);
    await session.stop();
  });

  it('keeps waiting until both connectivity and reachability are confirmed', async () => {
    const { leg1 } = await offlineInBackoff();
    const samples = (Network.getNetworkStateAsync as jest.Mock).mock.calls.length;

    emitNetworkState({});
    emitNetworkState(offline);
    emitNetworkState({ isConnected: true });
    emitNetworkState({ isInternetReachable: true });
    emitNetworkState({ isConnected: true, isInternetReachable: false });
    await flushMicro();

    expect((Network.getNetworkStateAsync as jest.Mock).mock.calls.length).toBe(samples);
    expect(lastLeg()).toBe(leg1);
  });

  it('wakes an offline start once and preserves backoff on repeated online updates', async () => {
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({
      isConnected: true,
      isInternetReachable: false,
    });
    (api.post as jest.Mock).mockRejectedValue(Object.assign(new Error('Busy'), { status: 503 }));
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await flushMicro();
    expect(tokenCalls()).toBe(0);

    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(online);
    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(1);
    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(1);

    emitNetworkState(offline);
    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    await session.stop();
  });

  it('interrupts the first short-leg delay on an actual return from offline', async () => {
    const { session, leg1 } = await boot();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(offline);
    leg1.serverClose(1006);
    await flushMicro();
    expect(tokenCalls()).toBe(1);
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue(online);
    emitNetworkState(online);
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    await session.stop();
  });

  it('keeps recording and polling when native network observation is unavailable', async () => {
    (Network.addNetworkStateListener as jest.Mock).mockImplementation(() => {
      throw new Error('Listener unavailable');
    });
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValueOnce(offline);
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await flushMicro();
    expect(tokenCalls()).toBe(0);
    await jest.advanceTimersByTimeAsync(1_000);
    const leg = lastLeg();
    leg.open();
    await flushMicro();

    ageLeg();
    leg.serverClose(1006);
    await flushMicro();
    const replacement = lastLeg();
    expect(replacement).not.toBe(leg);
    replacement.open();
    await flushMicro();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
    const stopping = session.stop();
    replacement.emit(commitEmpty);
    await stopping;
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    expect(releaseCaptureLease).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps a healthy leg and ignores stale callbacks if native listener removal throws', async () => {
    (Network.addNetworkStateListener as jest.Mock).mockReturnValueOnce({
      remove: () => {
        throw new Error('Cannot remove listener');
      },
    });
    const { leg1, session } = await boot({}, { recordingUri });
    await flushMicro();
    const stale = (Network.addNetworkStateListener as jest.Mock).mock.calls[0][0];
    expect(leg1.closed).toBe(false);
    ageLeg();
    (api.post as jest.Mock).mockRejectedValue(new Error('Busy'));
    leg1.serverClose(1006);
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    stale(offline);
    stale(online);
    await flushMicro();
    expect(tokenCalls()).toBe(2);
    await session.stop();
  });

  it('listens to the network only while a reconnect runs', async () => {
    const { leg1 } = await boot();
    expect(Network.addNetworkStateListener).not.toHaveBeenCalled();

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    expect(Network.getNetworkStateAsync).toHaveBeenCalledTimes(1);
    expect(Network.addNetworkStateListener).toHaveBeenCalledTimes(1);
    const subscription = (Network.addNetworkStateListener as jest.Mock).mock.results[0].value as {
      remove: jest.Mock;
    };
    expect(subscription.remove).not.toHaveBeenCalled();

    lastLeg().open();
    await flushMicro();
    expect(subscription.remove).toHaveBeenCalledTimes(1);
  });

  it('ends a waiting reconnect at Stop without sitting out the backoff', async () => {
    const { session } = await offlineInBackoff();
    const subscription = (Network.addNetworkStateListener as jest.Mock).mock.results[0].value as {
      remove: jest.Mock;
    };
    const samples = (Network.getNetworkStateAsync as jest.Mock).mock.calls.length;

    await session.stop();
    await flushMicro();

    expect(subscription.remove).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect((Network.getNetworkStateAsync as jest.Mock).mock.calls.length).toBe(samples);
  });

  it.each([
    { random: 0, first: 500 },
    { random: 0.999999, first: 1000 },
  ])('jitters successive retries starting at $first ms', async ({ random, first }) => {
    jest.spyOn(Math, 'random').mockReturnValue(random);
    const { session, leg1 } = await boot();
    (api.post as jest.Mock).mockRejectedValue(new Error('network down'));
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    for (const delay of [first, 2 * first]) {
      const calls = tokenCalls();
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(tokenCalls()).toBe(calls);
      await jest.advanceTimersByTimeAsync(1);
      expect(tokenCalls()).toBe(calls + 1);
    }
    await session.stop();
  });
});

describe('startRealtimeMeetingWs — a token request that never answers', () => {
  const TOKEN_TIMEOUT_MS = 12_000;
  const neverAnswers = (): Promise<never> => new Promise<never>(() => undefined);
  const signalOf = (call: number): AbortSignal =>
    ((api.post as jest.Mock).mock.calls[call][2] as { signal: AbortSignal }).signal;

  it('gives a reconnect its token request up after 12 s and tries again', async () => {
    const callbacks = { onError: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);
    (api.post as jest.Mock).mockImplementationOnce(neverAnswers);

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    const stalled = (api.post as jest.Mock).mock.calls.length - 1;
    expect(signalOf(stalled).aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS - 1);
    expect(signalOf(stalled).aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await flushMicro();
    expect(signalOf(stalled).aborted).toBe(true);

    // The retry's first backoff step, then a request that answers.
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicro();
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    await flushMicro();
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('gives a rotation its token request up after 12 s and reconnects instead', async () => {
    const callbacks = { onReconnecting: jest.fn(), onReconnected: jest.fn() };
    const { leg1 } = await boot(callbacks);
    (api.post as jest.Mock).mockImplementationOnce(neverAnswers);

    await advanceToRotation();
    await flushMicro();
    expect(lastLeg()).toBe(leg1);
    expect(callbacks.onReconnecting).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
    await flushMicro();
    expect(callbacks.onReconnecting).toHaveBeenCalledTimes(1);
    const leg2 = lastLeg();
    expect(leg2).not.toBe(leg1);
    leg2.open();
    await flushMicro();
    expect(callbacks.onReconnected).toHaveBeenCalledTimes(1);
    expect(LivePCMStreaming.stop).not.toHaveBeenCalled();
  });

  it('rejects an unrecorded start whose first token request never answers', async () => {
    (api.post as jest.Mock).mockImplementation(neverAnswers);
    const start = startRealtimeMeetingWs({}, {}, { wsFactory });
    const outcome = start.then(
      () => 'started',
      (error: Error) => error.message,
    );

    await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
    await flushMicro();

    await expect(outcome).resolves.toBe('Realtime token request timed out');
    expect(LivePCMStreaming.start).not.toHaveBeenCalled();
  });

  it('gives OpenAI its own deadline when the Gemini token request never answers', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({ providers: [{ id: 'gemini', default: true }] });
    apiWithGet.post.mockImplementation((path: string) =>
      path === '/api/gemini-live-token'
        ? neverAnswers()
        : new Promise((resolve) => {
            setTimeout(() => resolve({ clientSecret: 'ek_fallback' }), TOKEN_TIMEOUT_MS - 1);
          }),
    );

    try {
      const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
      await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
      expect(signalOf(0).aborted).toBe(true);
      await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS - 1);
      await flushMicro();
      expect(signalOf(1).aborted).toBe(false);

      const leg1 = lastLeg();
      expect(leg1.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_fallback']);
      leg1.open();
      const session = await startPromise;
      const stopping = session.stop();
      await flushMicro();
      leg1.emit(commitEmpty);
      await stopping;
    } finally {
      delete apiWithGet.get;
    }
  });

  it('leaves no timer behind once the token arrives', async () => {
    const { session, leg1 } = await boot();
    const stopped = session.stop();
    leg1.emit(commitEmpty);
    await stopped;
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('startRealtimeMeetingWs — audio frames on the socket', () => {
  const SAMPLE_RATE = 24000;
  const FRAME_MAX_BYTES = SAMPLE_RATE * 2;

  /** `bytes` of audible PCM16 whose content differs sample to sample. */
  const audio = (bytes: number, seed: number): Buffer => {
    const pcm = Buffer.alloc(bytes);
    for (let i = 0; i + 1 < bytes; i += 2) {
      pcm.writeInt16LE(((i * 31 + seed * 977) % 20000) - 10000, i);
    }
    return pcm;
  };

  const appended = (leg: FakeWebSocket): Buffer[] =>
    leg.appends().map((append) => Buffer.from(append.audio as string, 'base64'));

  it('replays a ring of several seconds as the same bytes, a second or less to a message', async () => {
    const { session, leg1 } = await boot();
    const first = audio(FRAME_MAX_BYTES, 1);
    emitFrame([...first]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10); // capture 0..1 s reaches leg one
    expect(appended(leg1)).toEqual([first]);
    leg1.emit(speechStarted('a', 0));
    leg1.emit(speechStopped('a', 1_000));
    leg1.emit(completed('a', 'first second'));

    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    // 3.75 s held while the socket is down, in frames that don't line up with a second.
    const held = [audio(30_000, 2), audio(50_002, 3), audio(4_798, 4), audio(95_200, 5)];
    for (const frame of held) emitFrame([...frame]);

    const leg2 = lastLeg();
    leg2.open();
    await flushMicro();

    const frames = appended(leg2);
    expect(frames.map((frame) => frame.length)).toEqual([
      FRAME_MAX_BYTES,
      FRAME_MAX_BYTES,
      FRAME_MAX_BYTES,
      36_000,
    ]);
    expect(Buffer.concat(frames).equals(Buffer.concat(held))).toBe(true);

    // The leg's clock still starts at the first byte it was sent, captured at 1 s, and runs
    // through every frame of the replay.
    leg2.emit(speechStarted('b', 500));
    leg2.emit(speechStopped('b', 3_500));
    leg2.emit(committed('b'));
    leg2.emit(completed('b', 'replayed'));
    expect(session.utterances()[1]).toMatchObject({
      itemId: 'L2:b',
      startMs: 1_500,
      endMs: 4_500,
    });
    expect(session.capturedMs()).toBe(4_750);
    expect(session.droppedMs()).toBe(0);
    expect(session.droppedWindows()).toEqual([]);

    // Everything the replay sent counts as sent: the next frame lands right after it.
    const next = audio(4_800, 6);
    emitFrame([...next]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(appended(leg2)[4]).toEqual(next);
    leg2.emit(speechStarted('c', 3_750));
    leg2.emit(completed('c', 'live again'));
    expect(session.utterances()[2]).toMatchObject({ itemId: 'L2:c', startMs: 4_750 });
  });

  it('sends a flush of a second or less as the one message it always was', async () => {
    const { leg1 } = await boot();
    const frame = audio(FRAME_MAX_BYTES, 7);
    emitFrame([...frame.subarray(0, 20_000)]);
    emitFrame([...frame.subarray(20_000)]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(appended(leg1)).toEqual([frame]);
  });

  async function failSecondSend() {
    const { session, leg1 } = await boot();
    ageLeg();
    leg1.serverClose(1006);
    await flushMicro();
    emitFrame([...audio(FRAME_MAX_BYTES, 1)]);
    emitFrame([...audio(FRAME_MAX_BYTES, 2)]);
    const leg2 = lastLeg();
    const send = leg2.send.bind(leg2);
    let sends = 0;
    leg2.send = (data: string): void => {
      sends += 1;
      if (sends === 2) throw new Error('INVALID_STATE_ERR');
      send(data);
    };
    leg2.open();
    await flushMicro();

    expect(appended(leg2)).toHaveLength(1);
    return { session, leg2 };
  }

  it("keeps the leg's clock on what the server was sent when a later frame's send throws", async () => {
    const { session, leg2 } = await failSecondSend();
    expect(session.droppedMs()).toBe(1_000);
    expect(session.droppedWindows()).toEqual([{ startMs: 1_000, endMs: 2_000, replayTail: true }]);

    // Capture 2..3 s follows the one second the server holds, so its 1.5 s is capture 2.5 s.
    emitFrame([...audio(FRAME_MAX_BYTES, 3)]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    expect(appended(leg2)).toHaveLength(2);
    leg2.emit(speechStarted('a', 1_500));
    leg2.emit(completed('a', 'after the failed send'));
    expect(session.utterances()[0]).toMatchObject({ startMs: 2_500 });
  });

  it('times a Stop commit through the successful prefix and only backfills the unsent suffix', async () => {
    const { session, leg2 } = await failSecondSend();
    const stopped = session.stop();
    leg2.emit(committed('a'));
    leg2.emit(completed('a', 'accepted first second'));
    await stopped;
    expect(session.utterances()[0]).toMatchObject({ startMs: 0, endMs: 1_000 });
    expect(session.droppedWindows()).toEqual([{ startMs: 1_000, endMs: 2_000, replayTail: true }]);
  });

  it('also recovers the sent prefix if the socket dies before transcribing it', async () => {
    const { session, leg2 } = await failSecondSend();
    leg2.serverClose(1006);
    await session.stop();
    expect(session.droppedMs()).toBe(1_000);
    expect(session.droppedWindows()).toEqual([{ startMs: 0, endMs: 2_000, replayTail: true }]);
  });

  it('places a later Stop turn after the failed frame', async () => {
    const { session, leg2 } = await failSecondSend();
    leg2.emit(speechStarted('one', 0));
    leg2.emit(speechStopped('one', 1000));
    leg2.emit(committed('one'));
    leg2.emit(completed('one', 'one'));
    emitFrame([...audio(FRAME_MAX_BYTES, 3)]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    const stopped = session.stop();
    leg2.emit(committed('three'));
    leg2.emit(completed('three', 'three'));
    await stopped;
    expect(session.utterances()[1]).toMatchObject({ startMs: 2000, endMs: 3000 });
    const { segments } = mapUtterancesToSegments(session.utterances(), 3);
    const transcript = mergeTranscript(segments, [
      { text: 'two', startMs: 1000, endMs: 2000, sortOrder: 0, speakerLabel: null },
    ]);
    expect(transcript.map((row) => row.text)).toEqual(['one', 'two', 'three']);
  });

  it('maps a delayed prefix end at the exact replay cut to the earlier audio', async () => {
    const { session, leg2 } = await failSecondSend();
    emitFrame([...audio(FRAME_MAX_BYTES, 3)]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    leg2.emit(speechStarted('one', 0));
    leg2.emit(speechStopped('one', 1000));
    leg2.emit(committed('one'));
    leg2.emit(completed('one', 'one'));
    leg2.serverClose(1006);
    await session.stop();
    expect(session.utterances()[0].endMs).toBe(1000);
  });

  it('does not commit silence after the last audible message of an OpenAI replay', async () => {
    const { session, leg1 } = await boot();
    emitFrame([...audio(FRAME_MAX_BYTES, 1)]);
    emitFrame([...Buffer.alloc(FRAME_MAX_BYTES)]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    leg1.emit(speechStarted('a', 0));
    leg1.emit(speechStopped('a', 1_000));
    leg1.emit(committed('a'));
    leg1.emit(completed('a', 'first second'));
    const stopped = session.stop();
    expect(leg1.didCommit()).toBe(false);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it.each([
    [0, 50, true],
    [0, 100, false],
    [400, 450, true],
    [400, 500, false],
    [950, 1000, true],
    [950, 1050, false],
  ] as const)(
    'tracks a native peak at %i ms against an OpenAI cut at %i ms',
    async (startMs, cutMs, shouldCommit) => {
      const { session, leg1 } = await boot({}, { sampleRate: 1000 });
      if (startMs) emitFrame(new Array(startMs * 2).fill(0));
      // Zero bytes ensure only the native peak can make this 100 ms frame audible.
      emitFrame(new Array(200).fill(0), { rms: 0.001, peak: 0.007 });
      emitFrame(new Array((1900 - startMs) * 2).fill(0));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      leg1.emit(speechStarted('word', startMs));
      leg1.emit(speechStopped('word', cutMs));
      leg1.emit(committed('word'));
      leg1.emit(completed('word', 'Word'));
      const stopped = session.stop();
      expect(leg1.didCommit()).toBe(shouldCommit);
      if (shouldCommit) leg1.emit(commitEmpty);
      await stopped;
      expect(session.droppedWindows()).toEqual([]);
    },
  );

  it('commits the audible part of a frame split by pre-roll when the second send fails', async () => {
    const { session, leg1 } = await boot({}, { sampleRate: 1000 });
    for (let i = 0; i < 23; i++) {
      emitFrame(new Array(200).fill(0));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    // Pre-roll (300 ms) and silence (650 ms) put 50 ms of the word on either side of the cut.
    const send = leg1.send.bind(leg1);
    jest
      .spyOn(leg1, 'send')
      .mockImplementationOnce(send)
      .mockImplementationOnce(() => {
        throw new Error('socket gone');
      });
    emitFrame(new Array(1300).fill(0));
    emitFrame(new Array(200).fill(0), { rms: 0.003, peak: 0.004 });
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    const stopped = session.stop();
    expect(leg1.didCommit()).toBe(true);
    leg1.emit(committed('prefix'));
    leg1.emit(completed('prefix', 'Yes'));
    await stopped;
    expect(session.droppedWindows()).toEqual([{ startMs: 3000, endMs: 3050, replayTail: true }]);
  });

  async function replayGemini(amplitudes: number[]) {
    (api.post as jest.Mock).mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_token',
    });
    const session = await startRealtimeMeetingWs(
      { provider: 'gemini', recordingUri: 'file:///documents/meeting-7.wav' },
      {},
      { wsFactory },
    );
    await flushMicro();
    const first = lastLeg();
    first.open();
    first.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await flushMicro();
    ageLeg();
    first.serverClose(1006);
    await flushMicro();
    for (const amplitude of amplitudes) {
      const second = Buffer.alloc(FRAME_MAX_BYTES);
      for (let i = 0; i < second.length; i += 2) second.writeInt16LE(amplitude, i);
      emitFrame([...second]);
    }
    const leg = lastLeg();
    leg.open();
    leg.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await flushMicro();
    expect(leg.sent).toHaveLength(1 + amplitudes.length); // setup and one message per second
    const complete = (text: string, startMs: number): void => {
      const inputTranscription = {
        text,
        speechStartOffsetMs: startMs,
        speechEndOffsetMs: startMs + 1_000,
      };
      const serverContent = { inputTranscription, generationComplete: true };
      leg.onmessage?.({ data: JSON.stringify({ serverContent }) });
    };
    return { session, leg, complete };
  }

  it('waits for the final Gemini replay message even when intervening silence dilutes the RMS', async () => {
    // Each spoken second clears 0.005 RMS but the four-second average does not.
    const { session, leg, complete } = await replayGemini([220, 0, 0, 220]);
    const stopped = session.stop();
    complete('First speaker', 0);
    expect(leg.closed).toBe(false);
    complete('Last speaker', 3_000);
    await stopped;
    expect(session.utterances().map((turn) => turn.text)).toEqual([
      'First speaker',
      'Last speaker',
    ]);
    expect(session.droppedWindows()).toEqual([]);
  });

  it('settles Gemini Stop after a replay ending in room tone below the gateway threshold', async () => {
    const { session, leg, complete } = await replayGemini([1500, 100, 100, 100]);
    const stopped = session.stop();
    complete('Last speaker', 0);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });
});

describe('startRealtimeMeetingWs — frame levels', () => {
  /** What the service measured before native sent levels: readInt16LE over every sample. */
  const referenceLevels = (pcm: Buffer): { rms: number; peak: number } => {
    const sampleCount = Math.floor(pcm.length / 2);
    let sumSquares = 0;
    let peak = 0;
    for (let i = 0; i < sampleCount; i++) {
      const sample = Math.abs(pcm.readInt16LE(i * 2)) / 0x7fff;
      if (sample > peak) peak = sample;
      sumSquares += sample * sample;
    }
    return { rms: Math.sqrt(sumSquares / sampleCount), peak };
  };

  const mixedPcm = (): Buffer => {
    const samples = [0, 1, -1, 300, -300, 0x7fff, -0x8000, 12345, -23456, 77];
    const pcm = Buffer.alloc(samples.length * 2);
    samples.forEach((sample, i) => pcm.writeInt16LE(sample, i * 2));
    return pcm;
  };

  it('measures a frame without levels exactly as before', async () => {
    const onAudioActivity = jest.fn();
    await boot({ onAudioActivity }, { sampleRate: 100 });
    const pcm = mixedPcm();

    emitFrame([...pcm]);

    const { rms, peak } = referenceLevels(pcm);
    expect(onAudioActivity).toHaveBeenCalledWith({ startMs: 0, endMs: 100, rms, peak });
    expect(peak).toBe(0x8000 / 0x7fff);
  });

  it("takes native's levels in place of its own measurement", async () => {
    const onAudioActivity = jest.fn();
    await boot({ onAudioActivity }, { sampleRate: 100 });

    // Bytes that measure as silence, so the reported levels can only be native's.
    emitFrame(new Array(200).fill(0), { rms: 0.25, peak: 0.5 });

    expect(onAudioActivity).toHaveBeenCalledWith({ startMs: 0, endMs: 1000, rms: 0.25, peak: 0.5 });
  });

  it.each([
    ['a missing peak', { rms: 0.25 }],
    ['a missing rms', { peak: 0.5 }],
    ['a level that is not a number', { rms: '0.25', peak: 0.5 }],
    ['a NaN level', { rms: Number.NaN, peak: 0.5 }],
    ['an infinite level', { rms: 0.25, peak: Number.POSITIVE_INFINITY }],
    ['a negative level', { rms: -0.25, peak: 0.5 }],
  ])('measures the frame itself given %s', async (_name, levels) => {
    const onAudioActivity = jest.fn();
    await boot({ onAudioActivity }, { sampleRate: 100 });
    const pcm = mixedPcm();

    emitFrame([...pcm], levels);

    expect(onAudioActivity).toHaveBeenCalledWith({
      startMs: 0,
      endMs: 100,
      ...referenceLevels(pcm),
    });
  });

  // sampleRate 100 → 200 bytes a second.
  const SECOND_BYTES = 200;
  const loudSecond = (): number[] => {
    const pcm = Buffer.alloc(SECOND_BYTES);
    for (let i = 0; i < SECOND_BYTES; i += 2) pcm.writeInt16LE(8000, i);
    return [...pcm];
  };

  /** Sends after 1 s of speech and then 5 s whose bytes are `second`, sent with `levels`. */
  async function sendsAfterFiveSeconds(
    second: number[],
    levels: Record<string, unknown>,
  ): Promise<number> {
    const { leg1 } = await boot({}, { sampleRate: 100 });
    emitFrame(loudSecond());
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    const before = leg1.sent.length;
    for (let i = 0; i < 5; i++) {
      emitFrame(second, levels);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
    }
    return leg1.sent.length - before;
  }

  it("gates silence on native's levels as it does on its own", async () => {
    // The 2 s hangover is sent, the 3 s after it held back.
    expect(await sendsAfterFiveSeconds(new Array(SECOND_BYTES).fill(0), {})).toBe(2);
    expect(await sendsAfterFiveSeconds(loudSecond(), { rms: 0, peak: 0 })).toBe(2);
  });

  it("keeps sending audio native's levels call audible", async () => {
    expect(await sendsAfterFiveSeconds(loudSecond(), {})).toBe(5);
    expect(
      await sendsAfterFiveSeconds(new Array(SECOND_BYTES).fill(0), { rms: 0.2, peak: 0.3 }),
    ).toBe(5);
  });

  it("commits a tail native's levels call audible, and not one they call silent", async () => {
    const stopAfterTail = async (levels: Record<string, unknown>): Promise<boolean> => {
      const { session, leg1 } = await boot({}, { sampleRate: 100 });
      emitFrame(new Array(SECOND_BYTES).fill(0), levels);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
      const stopping = session.stop();
      await flushMicro();
      leg1.emit(commitEmpty);
      await stopping;
      return leg1.didCommit();
    };
    expect(await stopAfterTail({ rms: 0.2, peak: 0.3 })).toBe(true);
    expect(await stopAfterTail({ rms: 0, peak: 0 })).toBe(false);
    expect(await stopAfterTail({})).toBe(false);
  });
});

describe('startRealtimeMeetingWs — Gemini Live 3.5 gateway & automatic fallback', () => {
  it('streams Gemini Live 3.5 via openwhispr.gemini.v1 with 24k->16k resampling and timed utterances', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [
        {
          id: 'gemini',
          default: true,
          models: [{ id: 'gemini-3.5-transcribe-live', default: true }],
        },
      ],
    });
    apiWithGet.post.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/api/gemini-live-token') {
        expect(body.meetingSessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        return {
          gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
          token: 'gw_tok_123',
          clientSecret: 'gw_tok_123',
          model: 'gemini-3.5-transcribe-live',
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const partials: string[] = [];
    const utterances: Array<{ text: string; startMs: number | null; endMs: number | null }> = [];
    const startPromise = startRealtimeMeetingWs(
      { language: 'en', keyterms: ['OpenWhispr', 'FluidAudio'], sampleRate: 24000 },
      {
        onPartial: (text) => partials.push(text),
        onUtterance: (u) => utterances.push({ text: u.text, startMs: u.startMs, endMs: u.endMs }),
      },
      { wsFactory },
    );

    await flushMicro();
    const leg1 = lastLeg();
    expect(leg1.url).toBe('wss://gateway.openwhispr.test/v1/gemini/live');
    expect(leg1.protocols).toEqual(['openwhispr.gemini.v1', 'auth.gw_tok_123']);

    leg1.open();
    expect(JSON.parse(leg1.sent[0])).toEqual({
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          mode: 'VERBATIM',
          languageCodes: ['en'],
          customVocabulary: ['OpenWhispr', 'FluidAudio'],
        },
      },
    });
    leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    const session = await startPromise;

    // Emit 100 ms of audible 24 kHz PCM16 mono with a linear ramp on the first 6 samples
    // (0, 100, 200, 300, 400, 500) to verify exact t=0.0 and t=1.5 3:2 resampling.
    const frame24k = Buffer.alloc(4800);
    for (let i = 0; i < 2400; i++) {
      frame24k.writeInt16LE(i < 6 ? i * 100 : 1200, i * 2);
    }
    emitFrame([...frame24k]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    const audioMsg = JSON.parse(leg1.sent[1]) as {
      realtimeInput?: { audio?: { data: string; mimeType: string } };
    };
    expect(audioMsg.realtimeInput?.audio?.mimeType).toBe('audio/pcm;rate=16000');
    const pcm16k = Buffer.from(audioMsg.realtimeInput?.audio?.data ?? '', 'base64');
    expect(pcm16k.length).toBe(3200);
    expect([
      pcm16k.readInt16LE(0),
      pcm16k.readInt16LE(2),
      pcm16k.readInt16LE(4),
      pcm16k.readInt16LE(6),
    ]).toEqual([0, 150, 300, 450]);

    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: { interimInputTranscription: { text: 'Hello from' } },
      }),
    });
    expect(partials).toContain('Hello from');

    // Gateway emits finalized inputTranscription WITHOUT a `finished` flag.
    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          inputTranscription: {
            text: 'Hello from Gemini Live.',
            speechStartOffsetMs: 10,
            speechEndOffsetMs: 95,
          },
        },
      }),
    });
    expect(utterances).toEqual([{ text: 'Hello from Gemini Live.', startMs: 10, endMs: 95 }]);

    // Cumulative partial prefix restatement is stripped; single-segment exact repeat is kept;
    // mid-word prefix without punctuation boundary is never stripped.
    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          interimInputTranscription: { text: 'Hello from Gemini Live.Closing words' },
        },
      }),
    });
    expect(partials[partials.length - 1]).toBe('Closing words');
    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          interimInputTranscription: { text: 'Hello from Gemini Live.' },
        },
      }),
    });
    expect(partials[partials.length - 1]).toBe('Hello from Gemini Live.');

    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          inputTranscription: { text: 'Yes', speechStartOffsetMs: 96, speechEndOffsetMs: 100 },
        },
      }),
    });
    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          interimInputTranscription: { text: 'Yesterday we met' },
        },
      }),
    });
    expect(partials[partials.length - 1]).toBe('Yesterday we met');

    // Open speech turn right before stop sends audioStreamEnd and drains on generationComplete.
    const secondFrame = Buffer.alloc(4800, 8);
    emitFrame([...secondFrame]);
    await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

    const stopping = session.stop();
    await flushMicro();
    const lastSent = JSON.parse(leg1.sent[leg1.sent.length - 1]);
    expect(lastSent).toEqual({ realtimeInput: { audioStreamEnd: true } });

    leg1.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          inputTranscription: {
            text: 'Closing words.',
            speechStartOffsetMs: 110,
            speechEndOffsetMs: 190,
          },
          generationComplete: true,
        },
      }),
    });
    await stopping;

    expect(session.utterances().map((u) => u.text)).toEqual([
      'Hello from Gemini Live.',
      'Yes',
      'Closing words.',
    ]);
    delete apiWithGet.get;
  });

  it('waits past an earlier generationComplete beyond 1.2s when substantial newer audible speech is draining, and records droppedWindows on 5.5s timeout', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', default: true }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_drain',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const startPromise = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;

      // Send 2000ms of audible audio (turn 1: 0-500ms, turn 2: 500-2000ms)
      const oneSecAudible = Buffer.alloc(48000);
      for (let i = 0; i < 24000; i++) oneSecAudible.writeInt16LE(1500, i * 2);
      emitFrame([...oneSecAudible]);
      emitFrame([...oneSecAudible]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      const stopping = session.stop();
      await flushMicro();

      // Turn 1 completes with generationComplete while 1500ms of audible speech (turn 2) is still draining.
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'First turn',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
            generationComplete: true,
          },
        }),
      });
      await flushMicro();

      // Must still stay open past 2500ms (> gateway's 1.2s settle window, within 5.5s ceiling)
      await jest.advanceTimersByTimeAsync(2500);
      expect(leg1.closed).toBe(false);

      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Second turn',
              speechStartOffsetMs: 600,
              speechEndOffsetMs: 1950,
            },
            generationComplete: true,
          },
        }),
      });
      await stopping;
      expect(leg1.closed).toBe(true);
      expect(session.utterances().map((u) => u.text)).toEqual(['First turn', 'Second turn']);
      expect(session.droppedWindows()).toEqual([]);

      // If Turn 2 never arrives within 5.5s, the leg must close uncleanly and expose the tail in droppedWindows
      const start2 = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg2 = lastLeg();
      leg2.open();
      leg2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session2 = await start2;

      emitFrame([...oneSecAudible]);
      emitFrame([...oneSecAudible]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      const stopping2 = session2.stop();
      await flushMicro();
      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Only first turn',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
            generationComplete: true,
          },
        }),
      });
      await jest.advanceTimersByTimeAsync(5600);
      await stopping2;
      expect(leg2.closed).toBe(true);
      expect(session2.droppedWindows()).toEqual([{ startMs: 500, endMs: 2000 }]);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('marks a turn the provider sent no speech offsets for as timed by estimate, and no other', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', default: true }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_estimate',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const startPromise = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg = lastLeg();
      leg.open();
      leg.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;

      const oneSecAudible = Buffer.alloc(48000);
      for (let i = 0; i < 24000; i++) oneSecAudible.writeInt16LE(1500, i * 2);
      emitFrame([...oneSecAudible]);
      emitFrame([...oneSecAudible]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      const turn = (inputTranscription: Record<string, unknown>) =>
        leg.onmessage?.({
          data: JSON.stringify({ serverContent: { inputTranscription, generationComplete: true } }),
        });
      turn({ text: 'Measured turn', speechStartOffsetMs: 0, speechEndOffsetMs: 500 });
      await flushMicro();
      turn({ text: 'No offsets' });
      await flushMicro();

      expect(session.utterances().map((u) => [u.text, u.timingEstimated ?? false])).toEqual([
        ['Measured turn', false],
        ['No offsets', true],
      ]);
      void session.stop();
      await jest.advanceTimersByTimeAsync(6000);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('does not permanently latch OpenAI fallback on transient Gemini token errors (including generic 503) and does not open fallback sockets after stop()', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', default: true }],
    });
    let geminiCalls = 0;
    apiWithGet.post.mockImplementation(async (path: string) => {
      if (path === '/api/gemini-live-token') {
        geminiCalls += 1;
        if (geminiCalls === 1) {
          throw Object.assign(new Error('Edge 503'), { status: 503 }); // transient 503 without MEETING_GEMINI_UNAVAILABLE
        }
        return {
          gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
          token: 'gw_tok_recovered',
          model: 'gemini-3.5-transcribe-live',
        };
      }
      return { clientSecret: 'ek_temp_fallback', model: 'gpt-4o-mini-transcribe' };
    });

    try {
      const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
      await flushMicro();
      // First leg fell back temporarily to OpenAI due to transient Gemini token error
      const leg1 = lastLeg();
      expect(leg1.url).toContain('api.openai.com/v1/realtime');
      leg1.open();
      const session = await startPromise;

      // When leg1 drops later, reconnect must retry Gemini instead of staying permanently latched on OpenAI
      ageLeg();
      leg1.serverClose(1006);
      await flushMicro();
      const leg2 = lastLeg();
      expect(leg2.url).toBe('wss://gateway.openwhispr.test/v1/gemini/live');
      expect(geminiCalls).toBe(2);

      // Stopping while leg2 (Gemini) is still connecting must NOT fall back to OpenAI after stop()
      const stopping = session.stop();
      leg2.serverClose(1006);
      await flushMicro();
      await stopping;
      expect(FakeWebSocket.instances).toHaveLength(2);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('falls back automatically to OpenAI Realtime when /api/gemini-live-token rejects with 403 or gateway fails setup', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', default: true }],
    });
    apiWithGet.post.mockImplementation(async (path: string) => {
      if (path === '/api/gemini-live-token') {
        throw Object.assign(new Error('Gemini rollout disabled'), { status: 403 });
      }
      return { clientSecret: 'ek_fallback', model: 'gpt-4o-mini-transcribe' };
    });

    try {
      const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      expect(leg1.url).toContain('api.openai.com/v1/realtime');
      expect(leg1.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_fallback']);
      leg1.open();
      const session = await startPromise;
      const stopping = session.stop();
      await flushMicro();
      leg1.emit(commitEmpty);
      await stopping;
    } finally {
      delete apiWithGet.get;
    }
  });

  it('preserves the first 100 highest-priority customVocabulary keyterms (H19)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_vocab',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const keyterms = Array.from({ length: 120 }, (_, i) => `term-${i + 1}`);
      const startPromise = startRealtimeMeetingWs({ keyterms }, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      const setupMsg = JSON.parse(leg1.sent[0]) as {
        setup: { inputAudioTranscription: { customVocabulary: string[] } };
      };
      expect(setupMsg.setup.inputAudioTranscription.customVocabulary).toHaveLength(100);
      expect(setupMsg.setup.inputAudioTranscription.customVocabulary[0]).toBe('term-1');
      expect(setupMsg.setup.inputAudioTranscription.customVocabulary[99]).toBe('term-100');
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;
      await session.stop();
    } finally {
      delete apiWithGet.get;
    }
  });

  it('honors terminal generationComplete immediately over ambient [0.002, 0.005) RMS tail noise without hanging or dropping windows (H20)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', defaultModel: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_ambient',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const startPromise = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;

      // 500 ms of real speech (~0.045 RMS >= 0.005 gateway threshold)
      const speechFrame = Buffer.alloc(24000);
      for (let i = 0; i < 12000; i++) speechFrame.writeInt16LE(1500, i * 2);
      emitFrame([...speechFrame]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      // 1500 ms of ambient room tone (~0.00305 RMS, inside [0.002, 0.005))
      const ambientFrame = Buffer.alloc(72000);
      for (let i = 0; i < 36000; i++) ambientFrame.writeInt16LE(100, i * 2);
      emitFrame([...ambientFrame]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      // Speech turn completes at 500 ms; 1500 ms of ambient tail noise follows.
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Real speech turn.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
          },
        }),
      });

      const progress = track(session.stop());
      await flushMicro();
      // Gateway sends terminal generationComplete without transcribing ambient noise.
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: { generationComplete: true },
        }),
      });
      await flushMicro();

      expect(progress.done()).toBe(true);
      expect(leg1.closed).toBe(true);
      expect(session.droppedWindows()).toEqual([]);
      expect(session.utterances().map((u) => u.text)).toEqual(['Real speech turn.']);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('saves stripped interimInputTranscription when generationComplete arrives without inputTranscription (L14)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_interim',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const startPromise = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;

      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'First sentence.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 400,
            },
          },
        }),
      });
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            interimInputTranscription: { text: 'First sentence. Final unconfirmed words' },
          },
        }),
      });

      const stopping = session.stop();
      await flushMicro();
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: { generationComplete: true },
        }),
      });
      await stopping;

      expect(session.utterances().map((u) => u.text)).toEqual([
        'First sentence.',
        'Final unconfirmed words',
      ]);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('aligns /api/note-recording-config selection with providers[0] and direct model/defaultModel fields (L14)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    // providers[0] is openai even though a later entry has default: true → must pick providers[0].
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [
        { id: 'openai', model: 'gpt-4o-mini-transcribe' },
        { id: 'gemini', default: true, model: 'gemini-3.5-transcribe-live' },
      ],
    });
    apiWithGet.post.mockResolvedValue({
      clientSecret: 'ek_first_provider',
      model: 'gpt-4o-mini-transcribe',
    });

    try {
      const startPromise = startRealtimeMeetingWs({}, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      expect(leg1.url).toContain('api.openai.com/v1/realtime');
      leg1.open();
      const session = await startPromise;
      const stopping = session.stop();
      leg1.emit(commitEmpty);
      await stopping;

      // When providers[0] is gemini with direct defaultModel (no models array), uses defaultModel.
      apiWithGet.get.mockResolvedValue({
        providers: [{ id: 'gemini', defaultModel: 'gemini-custom-live' }],
      });
      apiWithGet.post.mockImplementation(async (path: string, body: Record<string, unknown>) => {
        if (path === '/api/gemini-live-token') {
          expect(body.model).toBe('gemini-custom-live');
          return {
            gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
            token: 'gw_tok_direct',
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      });

      const start2 = startRealtimeMeetingWs({}, {}, { wsFactory });
      await flushMicro();
      const leg2 = lastLeg();
      leg2.open();
      expect(JSON.parse(leg2.sent[0])).toMatchObject({
        setup: { model: 'models/gemini-custom-live' },
      });
      leg2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session2 = await start2;
      await session2.stop();
    } finally {
      delete apiWithGet.get;
    }
  });

  it('does not mint tokens or open sockets if stop() fires mid-connect during network/config/token awaits (M6b)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    let resolveNetwork!: (state: { isConnected: boolean }) => void;
    let resolveConfig!: (cfg: unknown) => void;
    let resolveToken!: (tok: unknown) => void;

    try {
      // Case 1: stop() fires while Network.getNetworkStateAsync() is pending in runReconnect().
      (Network.getNetworkStateAsync as jest.Mock).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveNetwork = resolve;
        }),
      );
      apiWithGet.get = jest.fn();
      const s1 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m1.wav' },
        {},
        { wsFactory },
      );
      await s1.stop();
      const subscription = (Network.addNetworkStateListener as jest.Mock).mock.results[0].value;
      expect(subscription.remove).toHaveBeenCalledTimes(1);
      resolveNetwork({ isConnected: true });
      await flushMicro();
      expect(apiWithGet.get).not.toHaveBeenCalled();
      expect(apiWithGet.post).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Case 2: stop() fires while /api/note-recording-config is pending.
      apiWithGet.get = jest.fn(
        () =>
          new Promise((resolve) => {
            resolveConfig = resolve;
          }),
      );
      const s2 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m2.wav' },
        {},
        { wsFactory },
      );
      await flushMicro();
      expect(apiWithGet.get).toHaveBeenCalledTimes(1);
      await s2.stop();
      expect(apiWithGet.get.mock.calls[0][1].signal.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      resolveConfig({ providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }] });
      await flushMicro();
      expect(apiWithGet.post).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Case 3: stop() fires while /api/gemini-live-token is pending.
      apiWithGet.get = jest.fn().mockResolvedValue({
        providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
      });
      apiWithGet.post.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveToken = resolve;
          }),
      );
      const s3 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m3.wav' },
        {},
        { wsFactory },
      );
      await flushMicro();
      expect(apiWithGet.post).toHaveBeenCalledTimes(1);
      await s3.stop();
      expect(apiWithGet.post.mock.calls[0][2].signal.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      resolveToken({
        gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
        token: 'gw_tok_late',
        model: 'gemini-3.5-transcribe-live',
      });
      await flushMicro();
      expect(apiWithGet.post).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(0);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('does not promote geminiInterimText on mid-meeting cutovers or retracted interims, and waits on uncommitted speech during Stop drain (R4-H1)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_r4h1',
      model: 'gemini-3.5-transcribe-live',
    });

    const partials: string[] = [];
    try {
      const startPromise = startRealtimeMeetingWs(
        { sampleRate: 24000 },
        { onPartial: (text) => partials.push(text) },
        { wsFactory },
      );
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session = await startPromise;

      // 1. Mid-meeting cutover: interim arrives on new upstream socket while retiring socket emits generationComplete.
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            interimInputTranscription: { text: 'Ship on Friday' },
          },
        }),
      });
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: { generationComplete: true },
        }),
      });
      expect(session.utterances()).toEqual([]);

      // Real final arrives: must emit once (never double-emitting the earlier interim).
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Ship on Friday morning.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 400,
            },
          },
        }),
      });
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Confirmed second turn.',
              speechStartOffsetMs: 400,
              speechEndOffsetMs: 800,
            },
          },
        }),
      });
      expect(session.utterances().map((u) => u.text)).toEqual([
        'Ship on Friday morning.',
        'Confirmed second turn.',
      ]);

      // 2. Speculative filler retracted back to confirmed multi-segment prefix clears geminiInterimText and partial.
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            interimInputTranscription: {
              text: 'Ship on Friday morning. Confirmed second turn. uh',
            },
          },
        }),
      });
      expect(partials[partials.length - 1]).toBe('uh');
      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            interimInputTranscription: { text: 'Ship on Friday morning. Confirmed second turn.' },
          },
        }),
      });
      expect(partials[partials.length - 1]).toBe('');

      // Stopping now must NOT promote the retracted 'uh'.
      await session.stop();
      expect(session.utterances().map((u) => u.text)).toEqual([
        'Ship on Friday morning.',
        'Confirmed second turn.',
      ]);

      // 3. During Stop drain with substantial uncommitted speech (>500 ms >= 0.005 RMS), an intermediate
      //    generationComplete must NOT promote geminiInterimText or close the socket prematurely.
      const start2 = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg2 = lastLeg();
      leg2.open();
      leg2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session2 = await start2;

      const oneSecSpeech = Buffer.alloc(48000);
      for (let i = 0; i < 24000; i++) oneSecSpeech.writeInt16LE(1500, i * 2);
      emitFrame([...oneSecSpeech]);
      emitFrame([...oneSecSpeech]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'First turn.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
          },
        }),
      });
      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            interimInputTranscription: { text: 'First turn. Draft second turn' },
          },
        }),
      });

      const progress2 = track(session2.stop());
      await flushMicro();
      // Retiring cutover generationComplete arrives before the real second turn final.
      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: { generationComplete: true },
        }),
      });
      await flushMicro();
      expect(progress2.done()).toBe(false);
      expect(leg2.closed).toBe(false);
      expect(session2.utterances().map((u) => u.text)).toEqual(['First turn.']);

      // Real final + terminal generationComplete settles cleanly without duplicating the draft interim.
      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Final second turn.',
              speechStartOffsetMs: 600,
              speechEndOffsetMs: 1950,
            },
            generationComplete: true,
          },
        }),
      });
      await flushMicro();
      expect(progress2.done()).toBe(true);
      expect(leg2.closed).toBe(true);
      expect(session2.utterances().map((u) => u.text)).toEqual([
        'First turn.',
        'Final second turn.',
      ]);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('computes gatewaySpeech over the exact merged WS payload RMS rather than per-chunk max (R4-M2)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_r4m2',
      model: 'gemini-3.5-transcribe-live',
    });

    try {
      const start1 = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg1 = lastLeg();
      leg1.open();
      leg1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session1 = await start1;

      // 500 ms real speech (~0.0458 RMS)
      const speech500ms = Buffer.alloc(24000);
      for (let i = 0; i < 12000; i++) speech500ms.writeInt16LE(1500, i * 2);
      emitFrame([...speech500ms]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);

      leg1.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Initial speech.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
          },
        }),
      });

      // Two 450 ms payloads (900 ms > 500 ms grace), each containing one 20 ms click (~0.0107 RMS)
      // plus 430 ms silence so the merged WS payload RMS is ~0.00225 (< 0.005 gateway threshold).
      const click20ms = Buffer.alloc(960);
      for (let i = 0; i < 480; i++) click20ms.writeInt16LE(350, i * 2);
      const quiet430ms = Buffer.alloc(20640);
      for (let p = 0; p < 2; p++) {
        emitFrame([...click20ms]);
        emitFrame([...quiet430ms]);
        await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
      }

      const progress1 = track(session1.stop());
      await flushMicro();
      leg1.onmessage?.({
        data: JSON.stringify({ serverContent: { generationComplete: true } }),
      });
      await flushMicro();
      expect(progress1.done()).toBe(true);
      expect(leg1.closed).toBe(true);
      expect(session1.droppedWindows()).toEqual([]);

      // Contrast: a 900 ms tail whose merged payload RMS is >= 0.005 (~0.0061 RMS) MUST trip
      // gatewaySpeech and wait past an early generationComplete.
      const start2 = startRealtimeMeetingWs({ sampleRate: 24000 }, {}, { wsFactory });
      await flushMicro();
      const leg2 = lastLeg();
      leg2.open();
      leg2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      const session2 = await start2;

      emitFrame([...speech500ms]);
      await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Initial speech.',
              speechStartOffsetMs: 0,
              speechEndOffsetMs: 500,
            },
          },
        }),
      });

      const steadySpeech450ms = Buffer.alloc(21600);
      for (let i = 0; i < 10800; i++) steadySpeech450ms.writeInt16LE(200, i * 2);
      for (let p = 0; p < 2; p++) {
        emitFrame([...steadySpeech450ms]);
        await jest.advanceTimersByTimeAsync(FLUSH_MS + 10);
      }

      const progress2 = track(session2.stop());
      await flushMicro();
      leg2.onmessage?.({
        data: JSON.stringify({ serverContent: { generationComplete: true } }),
      });
      await flushMicro();
      expect(progress2.done()).toBe(false);
      expect(leg2.closed).toBe(false);

      leg2.onmessage?.({
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: 'Tail speech.',
              speechStartOffsetMs: 550,
              speechEndOffsetMs: 1350,
            },
            generationComplete: true,
          },
        }),
      });
      await flushMicro();
      expect(progress2.done()).toBe(true);
      expect(leg2.closed).toBe(true);
      expect(session2.droppedWindows()).toEqual([]);
    } finally {
      delete apiWithGet.get;
    }
  });

  it('does not schedule a dangling retry timer when stop() interrupts an in-flight connectLeg() or fallback fetch (R4-M3)', async () => {
    const apiWithGet = api as unknown as { get?: jest.Mock; post: jest.Mock };
    apiWithGet.get = jest.fn().mockResolvedValue({
      providers: [{ id: 'gemini', model: 'gemini-3.5-transcribe-live' }],
    });
    apiWithGet.post.mockResolvedValue({
      gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
      token: 'gw_tok_r4m3',
      model: 'gemini-3.5-transcribe-live',
    });

    const onReconnecting = jest.fn();
    try {
      // Case 1: stop() closes in-flight connectLeg() and socket emits onclose (1006).
      const session1 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m-r4m3-1.wav' },
        { onReconnecting },
        { wsFactory },
      );
      await flushMicro();
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(apiWithGet.post).toHaveBeenCalledTimes(1);

      const leg1 = lastLeg();
      await session1.stop();
      leg1.serverClose(1006);
      await flushMicro();

      expect(jest.getTimerCount()).toBe(0);
      expect(onReconnecting).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60_000);
      await flushMicro();
      expect(apiWithGet.post).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Case 2: stop() clears the connect timeout even if onclose never fires.
      const session2 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m-r4m3-2.wav' },
        { onReconnecting },
        { wsFactory },
      );
      await flushMicro();
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(apiWithGet.post).toHaveBeenCalledTimes(2);

      await session2.stop();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 1);
      await flushMicro();

      expect(jest.getTimerCount()).toBe(0);
      expect(onReconnecting).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60_000);
      await flushMicro();
      expect(apiWithGet.post).toHaveBeenCalledTimes(2);
      expect(FakeWebSocket.instances).toHaveLength(2);

      // Case 3: stop() during in-flight OpenAI fallback token fetch inside openLeg().
      let resolveFallbackToken!: (val: unknown) => void;
      apiWithGet.post.mockImplementation((path: string) => {
        if (path === '/api/gemini-live-token') {
          return Promise.resolve({
            gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
            token: 'gw_tok_r4m3_fb',
            model: 'gemini-3.5-transcribe-live',
          });
        }
        return new Promise((resolve) => {
          resolveFallbackToken = resolve;
        });
      });

      const session3 = await startRealtimeMeetingWs(
        { recordingUri: 'file:///docs/m-r4m3-3.wav' },
        { onReconnecting },
        { wsFactory },
      );
      await flushMicro();
      const leg3 = lastLeg();
      // Gemini leg fails before open -> openLeg starts fetchOpenAiCredentials().
      leg3.serverClose(1006);
      await flushMicro();
      const callsBeforeStop = apiWithGet.post.mock.calls.length;
      expect(jest.getTimerCount()).toBe(2); // The flush interval and one fallback deadline.

      await session3.stop();
      expect(apiWithGet.post.mock.calls[callsBeforeStop - 1][2].signal.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      resolveFallbackToken({ clientSecret: 'ek_late_fallback', model: 'gpt-4o-mini-transcribe' });
      await flushMicro();

      expect(jest.getTimerCount()).toBe(0);
      expect(onReconnecting).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60_000);
      await flushMicro();
      expect(apiWithGet.post).toHaveBeenCalledTimes(callsBeforeStop);
      expect(FakeWebSocket.instances).toHaveLength(3);
    } finally {
      delete apiWithGet.get;
    }
  });
});

describe('reconnect replay and Stop at audio boundaries', () => {
  const recordingUri = 'file:///documents/meeting-7.wav';

  async function replay(
    provider: 'gemini' | 'openai-realtime',
    levels: (number | { rms: number; peak: number })[],
    beforeDrop?: 'word' | 'wordAndGap',
  ) {
    if (provider === 'gemini') {
      (api.post as jest.Mock).mockResolvedValue({
        gatewayUrl: 'wss://gateway.openwhispr.test/v1/gemini/live',
        token: 'test',
      });
    }
    const session = await startRealtimeMeetingWs({ provider, recordingUri }, {}, { wsFactory });
    const open = async () => {
      const leg = lastLeg();
      leg.open();
      if (provider === 'gemini') leg.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      await flushMicro();
      return leg;
    };
    const complete = (leg: FakeWebSocket, text: string, start: number, end: number) => {
      if (provider === 'gemini') {
        const inputTranscription = { text, speechStartOffsetMs: start, speechEndOffsetMs: end };
        leg.onmessage?.({
          data: JSON.stringify({ serverContent: { inputTranscription, generationComplete: true } }),
        });
      } else {
        leg.emit(speechStarted(text, start));
        leg.emit(speechStopped(text, end));
        leg.emit(committed(text));
        leg.emit(completed(text, text));
      }
    };
    await flushMicro();
    const first = await open();
    if (beforeDrop) {
      emitFrame(new Array(48000).fill(7));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
      complete(first, 'Before', 0, 1000);
      expect(session.utterances()).toHaveLength(1);
      if (beforeDrop === 'wordAndGap') {
        emitFrame(new Array(48000).fill(7));
        await jest.advanceTimersByTimeAsync(FLUSH_MS);
      }
    }
    ageLeg();
    first.serverClose(1006);
    await flushMicro();
    // Each input represents 100 ms at 24 kHz, measured by JS or supplied by native.
    for (const amplitude of levels) {
      const pcm = Buffer.alloc(4800);
      if (typeof amplitude !== 'number') {
        emitFrame([...pcm], amplitude);
        continue;
      }
      for (let i = 0; i < 2400; i++) {
        pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * 230 * i) / 24000)), i * 2);
      }
      emitFrame([...pcm]);
    }
    const leg = await open();
    const final = (text: string, start: number, end: number) => complete(leg, text, start, end);
    return { session, leg, final };
  }

  it.each(['openai-realtime', 'gemini'] as const)(
    'drains a quiet last word on %s',
    async (provider) => {
      const levels = [...Array(17).fill(0), 150, 150, 150];
      const { session, leg, final } = await replay(provider, levels, 'word');
      const stopped = session.stop();
      expect(leg.closed).toBe(false);
      if (provider === 'gemini') {
        expect(leg.sent).toContain(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        final('Yes', 1700, 2000);
      } else {
        expect(leg.didCommit()).toBe(true);
        leg.emit(committed('last'));
        leg.emit(completed('last', 'Yes'));
      }
      await stopped;
      expect(session.utterances().map((u) => u.text)).toEqual(['Before', 'Yes']);
      expect(session.droppedWindows()).toEqual([]);
    },
  );

  it('keeps untimed Gemini text after the lost audio even when speech stopped before the cut', async () => {
    const send = FakeWebSocket.prototype.send;
    let frames = 0;
    jest.spyOn(FakeWebSocket.prototype, 'send').mockImplementation(function (
      this: FakeWebSocket,
      data,
    ) {
      if (JSON.parse(data).realtimeInput?.audio && ++frames === 2) throw new Error('send failed');
      send.call(this, data);
    });
    const { session, leg } = await replay('gemini', [
      ...Array(9).fill(600),
      0,
      ...Array(10).fill(600),
    ]);
    emitFrame(new Array(48000).fill(7));
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    // Both replies omit the start. The first ends before the cut even though it arrives later.
    const reply = (text: string, speechEndOffsetMs?: number) => {
      const inputTranscription = { text, speechEndOffsetMs };
      const serverContent = { inputTranscription, generationComplete: true };
      leg.onmessage?.({ data: JSON.stringify({ serverContent }) });
    };
    reply('one', 900);
    const stopped = session.stop();
    reply('three');
    await stopped;
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000, replayTail: true }]);
    expect(session.utterances()).toEqual([
      expect.objectContaining({ text: 'one', startMs: 0, endMs: 900 }),
      expect.objectContaining({ text: 'three', startMs: 2000, endMs: 3000 }),
    ]);
  });

  it('preserves Gemini speech in a reconnect that fits in one message', async () => {
    const { session, leg, final } = await replay('gemini', [250, 0, 0, 0, ...Array(6).fill(250)]);
    const stopped = session.stop();
    final('First', 0, 100);
    expect(leg.closed).toBe(false);
    final('Second', 400, 1000);
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['First', 'Second']);
  });

  it('waits for Gemini speech straddling a send boundary but accepts a peak-only tail', async () => {
    const speech = { rms: 0.006, peak: 0.009 };
    const { session, leg, final } = await replay('gemini', [
      ...Array(3).fill(speech),
      ...Array(4).fill(0),
      ...Array(6).fill(speech),
      ...Array(7).fill({ rms: 0.001, peak: 0.007 }),
    ]);
    const stopped = session.stop();
    final('First', 0, 300);
    expect(leg.closed).toBe(false);
    final('Second', 700, 1300);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it('keeps Gemini speech above the gateway threshold after 300 ms of silent pre-roll', async () => {
    const { session, leg, final } = await replay('gemini', Array(10).fill(1500));
    for (let i = 0; i < 23; i++) {
      emitFrame(new Array(4800).fill(0));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    // 600 ms above the speech floor, below it when averaged with the pre-roll.
    emitFrame(new Array(28800).fill(0), { rms: 0.0055, peak: 0.007 });
    const stopped = session.stop();
    final('First', 0, 1000);
    expect(leg.closed).toBe(false);
    final('Second', 3300, 3900);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it('keeps the socket open for speech occupying only part of a Gemini message', async () => {
    const { session, leg, final } = await replay('gemini', [
      ...Array(10).fill(1500),
      ...Array(4).fill(0),
      ...Array(6).fill(280),
    ]);
    const stopped = session.stop();
    final('First part', 0, 1000);
    expect(leg.closed).toBe(false);
    final('Last part', 1400, 2000);
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['First part', 'Last part']);
  });

  it('does not backfill silence after a short Gemini turn', async () => {
    const { session, leg, final } = await replay('gemini', [600, 600, ...Array(38).fill(0)]);
    const stopped = session.stop();
    final('Yes', 0, 200);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it('preserves a short reconnect word when Stop times out without a reply', async () => {
    const { session } = await replay('openai-realtime', [600, 600, 600], 'word');
    const stopped = session.stop();
    await jest.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
    await stopped;
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 1300, replayTail: true }]);
  });

  it('keeps the short-gap cutoff for silence after a credited replay word', async () => {
    const { session, leg, final } = await replay('gemini', [600, 600, ...Array(10).fill(0)]);
    final('Yes', 0, 200);
    leg.serverClose(1006);
    await session.stop();
    expect(session.droppedWindows()).toEqual([{ startMs: 200, endMs: 1200 }]);
  });

  it.each(['openai-realtime', 'gemini'] as const)(
    'recovers an unacknowledged last second on %s after native socket failure',
    async (provider) => {
      const { session, leg, final } = await replay(provider, Array(20).fill(2000));
      final('First part', 0, 1000);
      leg.readyState = 3;
      leg.onerror?.();
      leg.serverClose(1006);
      await session.stop();
      expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([
        expect.objectContaining({ startMs: 1000, endMs: 2000 }),
      ]);
    },
  );

  it('keeps the short second Gemini reply when Stop follows a two-second replay', async () => {
    const { session, leg, final } = await replay('gemini', [
      ...Array(10).fill(1800),
      0,
      ...Array(3).fill(2000),
      ...Array(6).fill(0),
    ]);
    const stopped = session.stop();
    final('First part', 0, 1000);
    expect(leg.closed).toBe(false);
    final('Yes', 1100, 1400);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['First part', 'Yes']);
    expect(session.droppedWindows()).toEqual([]);
  });

  it('waits for a live Gemini reply even when the pause falls inside a microphone frame', async () => {
    const { session, leg, final } = await replay('gemini', Array(10).fill(1800));
    final('First part', 0, 1000);
    // A 50 ms pause and the start of "Yes" share the first 100 ms frame. Every
    // frame clears the gateway threshold and the word ends within the last one.
    for (const rms of [0.021, 0.047, 0.035, 0.016, 0.007]) {
      emitFrame(new Array(4800).fill(0), { rms, peak: rms * 3 });
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    const stopped = session.stop();
    leg.onmessage?.({
      data: JSON.stringify({
        serverContent: { interimInputTranscription: { text: 'Yeah' }, generationComplete: true },
      }),
    });
    expect(leg.closed).toBe(false);
    expect(session.utterances().map((u) => u.text)).toEqual(['First part']);
    final('Yes', 1050, 1480);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.utterances().map((u) => u.text)).toEqual(['First part', 'Yes']);
    expect(session.droppedWindows()).toEqual([]);
  });

  it('keeps an unanswered short Gemini reply eligible for file recovery', async () => {
    const { session, leg, final } = await replay('gemini', [1800, 1800, 0, 2000, 2000]);
    const stopped = session.stop();
    final('First part', 0, 200);
    expect(leg.closed).toBe(false);
    await jest.advanceTimersByTimeAsync(5500);
    await stopped;
    expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([
      expect.objectContaining({ startMs: 200, endMs: 500 }),
    ]);
  });

  it('ignores an isolated click mixed with a confirmed Gemini turn', async () => {
    const { session, leg, final } = await replay('gemini', []);
    emitFrame(new Array(24000).fill(7));
    emitFrame(new Array(4800).fill(0));
    emitFrame(new Array(960).fill(0), { rms: 0.0107, peak: 0.0107 });
    emitFrame(new Array(4800).fill(0));
    const stopped = session.stop();
    final('Last word', 0, 500);
    expect(leg.closed).toBe(true);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it('recognizes a short reply made of adjacent 20 ms Gemini frames', async () => {
    const { session, leg, final } = await replay('gemini', [1800, 1800, 0]);
    for (let frame = 0; frame < 5; frame++) {
      emitFrame(new Array(960).fill(7));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    const stopped = session.stop();
    final('First part', 0, 200);
    expect(leg.closed).toBe(false);
    final('Yes', 300, 400);
    await stopped;
    expect(session.droppedWindows()).toEqual([]);
  });

  it.each(['openai-realtime', 'gemini'] as const)(
    'recovers both missing words around a credited half-second on %s',
    async (provider) => {
      const { session, leg, final } = await replay(provider, Array(15).fill(2000), 'wordAndGap');
      final('Middle', 0, 500);
      leg.readyState = 3;
      leg.onerror?.();
      leg.serverClose(1006);
      await session.stop();
      expect(session.utterances().map((u) => u.text)).toEqual(['Before', 'Middle']);
      expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([
        expect.objectContaining({ startMs: 1000, endMs: 2000 }),
        expect.objectContaining({ startMs: 2500, endMs: 3500 }),
      ]);
    },
  );

  it.each(['openai-realtime', 'gemini'] as const)(
    'recovers the audible first second evicted during a 21-second reconnect on %s',
    async (provider) => {
      const { session, leg, final } = await replay(provider, Array(210).fill(2000), 'word');
      final('After', 0, 20000);
      leg.serverClose(1006);
      await session.stop();
      expect(session.utterances().map((u) => u.text)).toEqual(['Before', 'After']);
      expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([
        expect.objectContaining({ startMs: 1000, endMs: 2000 }),
      ]);
    },
  );

  it.each(['openai-realtime', 'gemini'] as const)(
    'recovers an audible second when Stop arrives before %s reconnects',
    async (provider) => {
      const { session, leg } = await replay(provider, [], 'word');
      ageLeg();
      leg.serverClose(1006);
      await flushMicro();
      emitFrame(new Array(48000).fill(7));
      await session.stop();
      expect(session.utterances().map((u) => u.text)).toEqual(['Before']);
      expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([
        expect.objectContaining({ startMs: 1000, endMs: 2000 }),
      ]);
    },
  );

  it('keeps the cutoff for silence on both sides of a disconnect', async () => {
    const { session, leg } = await replay('openai-realtime', [], 'word');
    emitFrame(new Array(24000).fill(0));
    await jest.advanceTimersByTimeAsync(FLUSH_MS);
    ageLeg();
    leg.serverClose(1006);
    await flushMicro();
    emitFrame(new Array(24000).fill(0));
    await session.stop();
    expect(session.droppedWindows()).toEqual([{ startMs: 1000, endMs: 2000 }]);
    expect(splitWindows(session.droppedWindows(), BACKFILL_CHUNK_MS, BACKFILL_MIN_MS)).toEqual([]);
  });

  it('accounts for an older Gemini turn before Stop resolves after a rotation refusal', async () => {
    const { session, leg, final } = await replay('gemini', Array(10).fill(1600));
    final('Before', 0, 1000);
    for (let frame = 0; frame < 3; frame++) {
      emitFrame(new Array(48000).fill(7));
      await jest.advanceTimersByTimeAsync(FLUSH_MS);
    }
    const rotate = (ws: FakeWebSocket) => ws.onmessage?.({ data: JSON.stringify({ goAway: {} }) });
    rotate(leg);
    await flushMicro();
    const replacement = lastLeg();
    replacement.open();
    replacement.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await flushMicro();
    expect(replacement).not.toBe(leg);
    expect(leg.closed).toBe(false);
    (api.post as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Denied'), {
        status: 403,
        code: 'POLICY_MEETING_RECORDING_DISABLED',
      }),
    );
    rotate(replacement);
    await flushMicro();
    expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
    const snapshot = session
      .stop()
      .then(() => ({ windows: session.droppedWindows(), closed: leg.closed }));
    await jest.advanceTimersByTimeAsync(5501);
    expect(await snapshot).toEqual({
      windows: [expect.objectContaining({ startMs: 1000, endMs: 4000 })],
      closed: true,
    });
  });

  it('keeps the original retry deadline when the early connectivity check is stale', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    const started = Date.now(),
      online = { isConnected: true, isInternetReachable: true };
    (Network.getNetworkStateAsync as jest.Mock).mockImplementation(async () =>
      Date.now() - started < 30000 ? { isConnected: false, isInternetReachable: false } : online,
    );
    const session = await startRealtimeMeetingWs({ recordingUri }, {}, { wsFactory });
    await flushMicro();
    await jest.advanceTimersByTimeAsync(29900);
    emitNetworkState(online);
    await flushMicro();
    await jest.advanceTimersByTimeAsync(100);
    await session.stop();
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});
