import { useLayoutEffect } from 'react';
import { act, renderHook, type RenderHookResult } from '@testing-library/react-native';
import { useCloudMeeting, type CloudMeeting } from '@/hooks/useCloudMeeting';
import type {
  RealtimeCallbacks,
  RealtimeSession,
  RealtimeUtterance,
} from '@/services/transcription/RealtimeMeetingWsService';
import { reportCaptureInterrupted, reportSessionEnded } from '@/lib/meetingCaptureTelemetry';
import type { CloudMeetingResult } from '@/hooks/useCloudMeeting';

const mockStart = jest.fn();

jest.mock('@/services/transcription/RealtimeMeetingWsService', () => ({
  startRealtimeMeetingWs: (...args: unknown[]) => mockStart(...args),
}));

const mockFailedListeners: Array<() => void> = [];
const mockRemove = jest.fn();

jest.mock('../../../modules/live-pcm-streaming/src', () => ({
  addRecordingFailedListener: (callback: () => void) => {
    mockFailedListeners.push(callback);
    return { remove: mockRemove };
  },
}));

const mockGetInfo = jest.fn();

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: (...args: unknown[]) => mockGetInfo(...args),
}));

const mockBuildEffectiveDictionaryWords = jest.fn<string[], []>(() => []);

jest.mock('@/lib/dictationHints', () => ({
  buildEffectiveDictionaryWords: () => mockBuildEffectiveDictionaryWords(),
}));

jest.mock('@/lib/meetingCaptureTelemetry', () => ({
  reportCaptureInterrupted: jest.fn(),
  reportSessionEnded: jest.fn(),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A controllable stand-in for one realtime session and the callbacks it was started with. */
interface FakeSession {
  session: RealtimeSession & { stop: jest.Mock };
  callbacks: RealtimeCallbacks;
  start: Deferred<RealtimeSession>;
  drain: Deferred<void>;
  delivered: RealtimeUtterance[];
  setCapturedMs: (ms: number) => void;
  /** Delivers an utterance the way the reducer would: it is in the list before the callback. */
  deliver: (text: string) => void;
}

let sessions: FakeSession[] = [];

function utterance(text: string): RealtimeUtterance {
  return { itemId: `item-${text}`, text, startMs: null, endMs: null };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_000_000);
  sessions = [];
  mockFailedListeners.length = 0;
  mockRemove.mockClear();
  mockGetInfo.mockReset().mockResolvedValue({ exists: false });
  mockBuildEffectiveDictionaryWords.mockReset().mockReturnValue([]);
  (reportCaptureInterrupted as jest.Mock).mockClear();
  (reportSessionEnded as jest.Mock).mockClear();
  mockStart.mockReset().mockImplementation((_opts: unknown, callbacks: RealtimeCallbacks) => {
    const start = deferred<RealtimeSession>();
    const drain = deferred<void>();
    const delivered: RealtimeUtterance[] = [];
    let capturedMs = 0;
    const session = {
      stop: jest.fn(() => drain.promise),
      utterances: () => [...delivered],
      capturedMs: () => capturedMs,
      droppedMs: () => 0,
      droppedWindows: () => [],
    };
    sessions.push({
      session,
      callbacks,
      start,
      drain,
      delivered,
      setCapturedMs: (ms) => {
        capturedMs = ms;
      },
      deliver: (text) => {
        const next = utterance(text);
        delivered.push(next);
        callbacks.onUtterance?.(next);
      },
    });
    return start.promise;
  });
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

type Props = { enabled: boolean };
type Setup = RenderHookResult<CloudMeeting, Props> & {
  onUtterance: jest.Mock;
  setEnabled: (enabled: boolean) => void;
};

function setup(enabled = true, recordingUri?: string): Setup {
  const onUtterance = jest.fn();
  const hook = renderHook(
    (p: Props) => useCloudMeeting({ enabled: p.enabled, onUtterance, recordingUri }),
    {
      initialProps: { enabled },
    },
  );
  return {
    ...hook,
    onUtterance,
    setEnabled: (next) => hook.rerender({ enabled: next }),
  };
}

const latest = (): FakeSession => sessions[sessions.length - 1];

async function goLive(fake: FakeSession = latest()): Promise<void> {
  await act(async () => {
    fake.start.resolve(fake.session);
    await Promise.resolve();
  });
}

function tick(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

describe('useCloudMeeting', () => {
  it('starts a second session in the same mount from fresh state', async () => {
    const { result, onUtterance, setEnabled } = setup();
    const first = latest();
    await goLive(first);
    first.setCapturedMs(12_000);
    act(() => {
      first.deliver('one');
      first.deliver('two');
      first.callbacks.onReconnecting?.();
      first.callbacks.onCaptureState?.({ capturing: false, reason: 'interruption' });
    });
    tick(1_000);
    expect(result.current).toMatchObject({
      status: 'interrupted',
      reconnects: 1,
      interruptions: 1,
      capturedSeconds: 12,
    });
    expect(result.current.utterances).toHaveLength(2);

    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    await act(async () => {
      first.drain.resolve();
      await stopped;
    });
    setEnabled(false);
    setEnabled(true);

    const second = latest();
    expect(second).not.toBe(first);
    expect(result.current).toMatchObject({
      status: 'connecting',
      error: null,
      partialText: '',
      utterances: [],
      capturedSeconds: 0,
      droppedSeconds: 0,
      interruptions: 0,
      reconnects: 0,
      liveSinceMs: null,
    });

    await goLive(second);
    tick(1_000);
    expect(result.current.status).toBe('live');
    expect(result.current.interruptions).toBe(0);

    onUtterance.mockClear();
    act(() => {
      second.deliver('fresh');
    });
    expect(onUtterance).toHaveBeenCalledWith(utterance('fresh'), 0, 0);
    expect(result.current.utterances.map((u) => u.text)).toEqual(['fresh']);
  });

  it('the first render of a new session shows no utterances from the previous one', async () => {
    const committed: { enabled: boolean; utterances: number; liveSinceMs: number | null }[] = [];
    const hook = renderHook(
      (p: Props) => {
        const meeting = useCloudMeeting({ enabled: p.enabled });
        // What reached the screen: a value only seen by a discarded render never commits.
        useLayoutEffect(() => {
          committed.push({
            enabled: p.enabled,
            utterances: meeting.utterances.length,
            liveSinceMs: meeting.liveSinceMs,
          });
        });
        return meeting;
      },
      { initialProps: { enabled: true } },
    );
    const first = latest();
    await goLive(first);
    act(() => {
      first.deliver('previous meeting');
    });
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = hook.result.current.stop();
    });
    await act(async () => {
      first.drain.resolve();
      await stopped;
    });
    hook.rerender({ enabled: false });
    committed.length = 0;
    hook.rerender({ enabled: true });
    expect(committed[0]).toEqual({ enabled: true, utterances: 0, liveSinceMs: null });
  });

  it('returning to idle clears the previous transcript', async () => {
    const hook = renderHook(
      (p: { enabled: boolean; retained: boolean }) =>
        useCloudMeeting({ enabled: p.enabled, retained: p.retained }),
      { initialProps: { enabled: true, retained: true } },
    );
    const first = latest();
    await goLive(first);
    act(() => {
      first.deliver('one');
    });
    // Finishing: the session stopped, but its meeting is still being finalized.
    hook.rerender({ enabled: false, retained: true });
    expect(hook.result.current.utterances).toHaveLength(1);
    // Idle: nothing of the finished meeting is kept.
    hook.rerender({ enabled: false, retained: false });
    expect(hook.result.current.utterances).toEqual([]);
    expect(hook.result.current.liveSinceMs).toBeNull();
    expect(hook.result.current.capturedSeconds).toBe(0);
  });

  it('resolves Stop while connecting with nothing and stops the session once it starts', async () => {
    const { result } = setup();
    const fake = latest();

    let stopResult: CloudMeetingResult | null = null;
    await act(async () => {
      stopResult = await result.current.stop();
    });
    expect(stopResult).toEqual({ utterances: [], droppedWindows: [], recordingUri: null });

    await goLive(fake);
    expect(fake.session.stop).toHaveBeenCalledTimes(1);
    expect(result.current.liveSinceMs).toBeNull();
  });

  it('drains an opening local writer before Stop decides if the recording is empty', async () => {
    const recordingUri = 'file:///docs/meeting-1.wav';
    const { result, setEnabled } = setup(true, recordingUri);
    const fake = latest();
    const stopped = result.current.stop();
    const settled = jest.fn();
    stopped.then(settled);
    setEnabled(false);
    await goLive(fake);
    expect(fake.session.stop).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    fake.drain.resolve();
    await expect(stopped).resolves.toMatchObject({ recordingUri });
  });

  it('observes recording-failed emitted during stop() even after enabled flips false', async () => {
    const recordingUri = 'file:///docs/meeting-1.wav';
    const { result, setEnabled } = setup(true, recordingUri);
    const fake = latest();
    await goLive(fake);
    mockRemove.mockClear();

    const stopped = result.current.stop();
    setEnabled(false);
    // Listener stays attached while stop() drains the native writer.
    expect(mockRemove).not.toHaveBeenCalled();
    act(() => {
      mockFailedListeners.forEach((listener) => listener());
    });
    fake.drain.resolve();
    await expect(stopped).resolves.toMatchObject({ recordingUri: null });
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it('waits for the drain and returns every utterance, including one delivered meanwhile', async () => {
    const { result, onUtterance } = setup();
    const fake = latest();
    await goLive(fake);
    act(() => {
      fake.deliver('before stop');
    });

    let settled = false;
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
      void stopped.then(() => {
        settled = true;
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.session.stop).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    act(() => {
      fake.deliver('last words');
    });
    expect(onUtterance).toHaveBeenLastCalledWith(utterance('last words'), 1, 0);

    let final: RealtimeUtterance[] = [];
    await act(async () => {
      fake.drain.resolve();
      final = (await stopped).utterances;
    });
    expect(final.map((u) => u.text)).toEqual(['before stop', 'last words']);
  });

  it('keeps the status on a non-fatal error and ends it on a close it did not start', async () => {
    const { result } = setup();
    const fake = latest();
    await goLive(fake);

    act(() => {
      fake.callbacks.onError?.({ error: { message: 'rate limited for a moment' } });
    });
    expect(result.current.status).toBe('live');
    expect(result.current.error).toBe('rate limited for a moment');

    act(() => {
      fake.callbacks.onClose?.();
    });
    expect(result.current.status).toBe('error');
  });

  it('exposes a start that failed before any session, with its native code', async () => {
    const { result } = setup(true, 'file:///docs/meeting-audio/42.wav');
    const fake = latest();
    expect(result.current.startFailure).toBeNull();

    await act(async () => {
      fake.start.reject(
        Object.assign(new Error('Session activation failed'), { code: 'MIC_UNAVAILABLE' }),
      );
      await Promise.resolve();
    });

    expect(result.current.status).toBe('error');
    expect(result.current.startFailure).toEqual({
      code: 'MIC_UNAVAILABLE',
      message: 'Session activation failed',
    });
  });

  it('a session that ends mid-meeting is not a start failure', async () => {
    const { result } = setup();
    const fake = latest();
    await goLive(fake);

    act(() => {
      fake.callbacks.onStreamEnded?.({
        error: new Error('Unauthorized'),
        capturing: false,
        refusedStart: false,
      });
      fake.callbacks.onError?.({ error: { message: 'Unauthorized' } });
      fake.callbacks.onClose?.();
    });

    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('Unauthorized');
    expect(result.current.startFailure).toBeNull();
  });

  it.each([true, false])(
    'reports a stream the plan limit ended once, whether or not capture goes on (%s)',
    async (capturing) => {
      const onPlanLimitReached = jest.fn();
      renderHook(() => useCloudMeeting({ enabled: true, onPlanLimitReached }));
      const fake = latest();
      await goLive(fake);

      act(() => {
        fake.callbacks.onStreamEnded?.({
          error: Object.assign(new Error('Limit'), { status: 429, code: 'MEETING_LIMIT_REACHED' }),
          capturing,
          refusedStart: false,
        });
      });

      expect(onPlanLimitReached).toHaveBeenCalledTimes(1);
    },
  );

  it('does not report the plan limit for any other end', async () => {
    const onPlanLimitReached = jest.fn();
    renderHook(() => useCloudMeeting({ enabled: true, onPlanLimitReached }));
    const fake = latest();
    await goLive(fake);

    act(() => {
      fake.callbacks.onStreamEnded?.({
        error: Object.assign(new Error('Weekly word limit reached'), { status: 429 }),
        capturing: true,
        refusedStart: false,
      });
    });

    expect(onPlanLimitReached).not.toHaveBeenCalled();
  });

  it('a meeting the org refused before any token is a start failure', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    const message = 'Meeting recording is disabled by your organization.';

    act(() => {
      fake.callbacks.onStreamEnded?.({
        error: Object.assign(new Error(message), {
          status: 403,
          code: 'POLICY_MEETING_RECORDING_DISABLED',
        }),
        capturing: false,
        refusedStart: true,
      });
      fake.callbacks.onError?.({ error: { message } });
      fake.callbacks.onClose?.();
    });

    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe(message);
    expect(result.current.startFailure).toEqual({
      code: 'POLICY_MEETING_RECORDING_DISABLED',
      message,
    });
    expect(reportSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('keeps a recorded meeting recording once its live stream ends, saying why', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    act(() => {
      fake.callbacks.onConnected?.();
      fake.callbacks.onPartial?.('half a', 'item-1');
      fake.callbacks.onReconnecting?.();
    });

    act(() => {
      fake.callbacks.onStreamEnded?.({
        error: new Error('Unauthorized'),
        capturing: true,
        refusedStart: false,
      });
    });

    expect(result.current.status).toBe('recording-only');
    expect(result.current.error).toBe('Unauthorized');
    expect(result.current.partialText).toBe('');
    expect(result.current.startFailure).toBeNull();
    expect(reportSessionEnded).toHaveBeenCalledTimes(1);
    // The clock keeps running: the recording is still taking the meeting.
    fake.setCapturedMs(9_000);
    tick(1_000);
    expect(result.current.capturedSeconds).toBe(9);
    expect(result.current.status).toBe('recording-only');

    // Stop still finishes the session and hands over the recording for the post-pass.
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect(fake.session.stop).toHaveBeenCalledTimes(1);
    expect((value as unknown as CloudMeetingResult).recordingUri).toBe(
      'file:///docs/meeting-7.wav',
    );
  });

  it('reads a stream-ended meeting as ended once its recording fails too', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    act(() => {
      fake.callbacks.onStreamEnded?.({
        error: new Error('Unauthorized'),
        capturing: true,
        refusedStart: false,
      });
    });
    expect(result.current.status).toBe('recording-only');

    act(() => {
      mockFailedListeners[0]();
    });

    expect(result.current.status).toBe('error');
  });

  it("the next session starts without the last one's start failure", async () => {
    const { result, setEnabled } = setup();
    await act(async () => {
      latest().start.reject(new Error('Token request failed'));
      await Promise.resolve();
    });
    expect(result.current.startFailure).not.toBeNull();

    setEnabled(false);
    setEnabled(true);

    expect(result.current.startFailure).toBeNull();
    expect(result.current.status).toBe('connecting');
  });

  it('counts one interruption when the native event and the stall check both see it', async () => {
    const { result } = setup();
    const fake = latest();
    await goLive(fake);
    fake.setCapturedMs(1_000);
    tick(1_000);

    act(() => {
      fake.callbacks.onCaptureState?.({ capturing: false, reason: 'interruption' });
    });
    // No audio grows for well past the stall window while the mic is down.
    tick(10_000);
    expect(result.current.interruptions).toBe(1);

    act(() => {
      fake.callbacks.onCaptureState?.({ capturing: true, reason: 'interruptionEnded' });
    });
    fake.setCapturedMs(2_000);
    tick(1_000);
    expect(result.current.status).toBe('live');
    expect(result.current.interruptions).toBe(1);

    act(() => {
      fake.callbacks.onCaptureState?.({ capturing: false, reason: 'interruption' });
    });
    expect(result.current.interruptions).toBe(2);
    expect(reportCaptureInterrupted).toHaveBeenCalledTimes(2);
  });

  it('reports when the session went live, not when it was asked to start', async () => {
    const { result } = setup();
    expect(result.current.liveSinceMs).toBeNull();

    // A slow first-run permission prompt and connect.
    act(() => {
      jest.advanceTimersByTime(45_000);
    });
    expect(result.current.liveSinceMs).toBeNull();
    await goLive();
    expect(result.current.liveSinceMs).toBe(1_045_000);
  });

  it('keeps a recorded meeting connecting until its first connection, with the clock running', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    fake.setCapturedMs(4_000);
    tick(1_000);
    // Capture runs (the file takes the audio), but no socket has been accepted yet.
    expect(result.current.status).toBe('connecting');
    expect(result.current.capturedSeconds).toBe(4);
    expect(result.current.liveSinceMs).not.toBeNull();

    act(() => {
      fake.callbacks.onConnected?.();
    });
    expect(result.current.status).toBe('live');
  });

  it('does not count a recorded meeting that starts offline as a reconnect', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    act(() => {
      fake.callbacks.onReconnecting?.();
    });
    expect(result.current.status).toBe('reconnecting');
    expect(result.current.reconnects).toBe(0);

    act(() => {
      fake.callbacks.onConnected?.();
      fake.callbacks.onReconnected?.();
    });
    expect(result.current.status).toBe('live');

    act(() => {
      fake.callbacks.onReconnecting?.();
    });
    // A drop after the first connection is a real reconnect.
    expect(result.current.reconnects).toBe(1);
  });

  it('returns the recording and the dropped windows at stop, read after the stop settled', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    expect(mockStart.mock.calls[0][0]).toMatchObject({
      recordingUri: 'file:///docs/meeting-7.wav',
    });
    await goLive(fake);
    const windows = [{ startMs: 1_000, endMs: 2_000 }];
    const droppedWindows = fake.session as { droppedWindows: () => typeof windows };
    droppedWindows.droppedWindows = () => []; // nothing yet: the stop adds the window
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    droppedWindows.droppedWindows = () => windows;
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect(value).toEqual({
      utterances: [],
      droppedWindows: windows,
      recordingUri: 'file:///docs/meeting-7.wav',
    });
  });

  it('returns a recording whose writer failed when the file still holds audio', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    act(() => {
      mockFailedListeners[0]();
    });
    // The writer keeps a file it had already written audio to.
    mockGetInfo.mockResolvedValue({ exists: true, size: 44 + 32_000 });
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).recordingUri).toBe(
      'file:///docs/meeting-7.wav',
    );
    expect(mockGetInfo).toHaveBeenCalledWith('file:///docs/meeting-7.wav');
  });

  it('returns no recording when the failed file holds only a header', async () => {
    const { result } = setup(true, 'file:///docs/meeting-7.wav');
    const fake = latest();
    await goLive(fake);
    act(() => {
      mockFailedListeners[0]();
    });
    mockGetInfo.mockResolvedValue({ exists: true, size: 44 });
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: 'x',
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).recordingUri).toBeNull();
  });

  it('returns no recording after a recording-failed event, and not for a later session', async () => {
    const { result, setEnabled } = setup(true, 'file:///docs/meeting-7.wav');
    const first = latest();
    expect(mockFailedListeners).toHaveLength(1);
    await goLive(first);
    act(() => {
      mockFailedListeners[0]();
    });
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: 'x',
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      first.drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).recordingUri).toBeNull();

    setEnabled(false);
    expect(mockRemove).toHaveBeenCalled();
    setEnabled(true);
    const second = latest();
    await goLive(second);
    // A late event from the first session's listener must not mark the second.
    act(() => {
      mockFailedListeners[0]();
    });
    act(() => {
      stopped = result.current.stop();
    });
    await act(async () => {
      second.drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).recordingUri).toBe(
      'file:///docs/meeting-7.wav',
    );
  });

  it('says the meeting is recording until its recording fails, and again for a later session', async () => {
    const { result, setEnabled } = setup(true, 'file:///docs/meeting-7.wav');
    await goLive();
    expect(result.current.recording).toBe(true);

    act(() => {
      mockFailedListeners[0]();
    });
    expect(result.current.recording).toBe(false);

    setEnabled(false);
    setEnabled(true);
    await goLive();
    expect(result.current.recording).toBe(true);
    // A late event from the first session's listener must not mark the second.
    act(() => {
      mockFailedListeners[0]();
    });
    expect(result.current.recording).toBe(true);
  });

  it('says a meeting with no recording requested is not recording', async () => {
    const { result } = setup();
    await goLive();

    expect(result.current.recording).toBe(false);
  });

  it('returns no recording when none was requested', async () => {
    const { result } = setup();
    await goLive();
    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: 'x',
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      latest().drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).recordingUri).toBeNull();
  });

  it('stop() excludes utterances dropped by hallucinationGuard and retains clean ones', async () => {
    const { result } = setup();
    await goLive();
    const fake = latest();

    act(() => {
      fake.deliver('Actual meeting decision.');
      // Stock hallucination boilerplate during silence: dropped by hallucinationGuard.
      fake.deliver('Thank you for watching!');
    });
    expect(result.current.utterances.map((u) => u.text)).toEqual(['Actual meeting decision.']);

    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect((value as unknown as CloudMeetingResult).utterances.map((u) => u.text)).toEqual([
      'Actual meeting decision.',
    ]);
  });

  it('marks a turn the guard trimmed as timed by estimate, since its times span the cut words', async () => {
    const { result } = setup();
    await goLive();
    const fake = latest();
    const loop = `We agreed on the launch date. ${'Thank you. '.repeat(12).trim()}`;

    act(() => {
      fake.deliver('Actual meeting decision.');
      fake.deliver(loop);
    });
    const kept = result.current.utterances.map((u) => u.text);
    expect(kept).toHaveLength(2);
    expect(kept[1]).not.toBe(loop);

    let stopped: Promise<CloudMeetingResult> = Promise.resolve({
      utterances: [],
      droppedWindows: [],
      recordingUri: null,
    });
    act(() => {
      stopped = result.current.stop();
    });
    let value: CloudMeetingResult | null = null;
    await act(async () => {
      fake.drain.resolve();
      value = await stopped;
    });
    expect(
      (value as unknown as CloudMeetingResult).utterances.map((u) => [
        u.text,
        u.timingEstimated ?? false,
      ]),
    ).toEqual([
      ['Actual meeting decision.', false],
      [kept[1], true],
    ]);
  });

  it('passes keyterms into hallucinationGuard so dictionary words survive in non-Latin meetings', async () => {
    const hook = renderHook(() =>
      useCloudMeeting({
        enabled: true,
        language: 'ja',
        keyterms: ['OpenWhispr'],
      }),
    );
    await goLive();
    const fake = latest();

    act(() => {
      const knownTerm: RealtimeUtterance = {
        itemId: 'item-known',
        text: 'OpenWhispr',
        startMs: 0,
        endMs: 500,
        avgLogprob: -1.1,
      };
      fake.delivered.push(knownTerm);
      fake.callbacks.onUtterance?.(knownTerm);

      const unknownTerm: RealtimeUtterance = {
        itemId: 'item-unknown',
        text: 'RandomNoise',
        startMs: 600,
        endMs: 1100,
        avgLogprob: -1.1,
      };
      fake.delivered.push(unknownTerm);
      fake.callbacks.onUtterance?.(unknownTerm);
    });

    expect(hook.result.current.utterances.map((u) => u.text)).toEqual(['OpenWhispr']);
  });

  it('falls back to buildEffectiveDictionaryWords() when keyterms is omitted', async () => {
    mockBuildEffectiveDictionaryWords.mockReturnValueOnce(['FluidAudio']);
    const hook = renderHook(() => useCloudMeeting({ enabled: true, language: 'ja' }));
    await goLive();
    const fake = latest();

    act(() => {
      const dictTerm: RealtimeUtterance = {
        itemId: 'item-dict',
        text: 'FluidAudio',
        startMs: 0,
        endMs: 500,
        avgLogprob: -1.1,
      };
      fake.delivered.push(dictTerm);
      fake.callbacks.onUtterance?.(dictTerm);
    });

    expect(mockBuildEffectiveDictionaryWords).toHaveBeenCalledTimes(1);
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ keyterms: ['FluidAudio'] }),
      expect.any(Object),
    );
    expect(hook.result.current.utterances.map((u) => u.text)).toEqual(['FluidAudio']);
  });

  it('forwards explicit empty keyterms: [] consistently without invoking buildEffectiveDictionaryWords (R4-L4)', async () => {
    mockBuildEffectiveDictionaryWords.mockReturnValue(['FluidAudio']);
    renderHook(() => useCloudMeeting({ enabled: true, language: 'ja', keyterms: [] }));
    await goLive();

    expect(mockBuildEffectiveDictionaryWords).not.toHaveBeenCalled();
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ keyterms: [] }),
      expect.any(Object),
    );
  });

  it("checks a short fragment's script against the spoken languages when no single one is set", async () => {
    const deliver = async (spokenLanguages?: string[]): Promise<string[]> => {
      const hook = renderHook(() =>
        useCloudMeeting({ enabled: true, keyterms: [], spokenLanguages }),
      );
      await goLive();
      const fake = latest();
      act(() => {
        for (const [itemId, text] of [
          ['item-speech', 'We agreed on the launch date.'],
          ['item-blip', 'Да.'],
        ]) {
          const heard: RealtimeUtterance = { itemId, text, startMs: 0, endMs: 500 };
          fake.delivered.push(heard);
          fake.callbacks.onUtterance?.(heard);
        }
      });
      const texts = hook.result.current.utterances.map((u) => u.text);
      hook.unmount();
      return texts;
    };

    expect(await deliver(['en', 'es'])).toEqual(['We agreed on the launch date.']);
    expect(await deliver()).toEqual(['We agreed on the launch date.', 'Да.']);
  });
});
