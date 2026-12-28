import logger from "./logger";

// lib.dom has no typing for Chromium's silent sink yet.
type SilentSink = { type: "none" };
type CaptureContextOptions = AudioContextOptions & { sinkId?: SilentSink };
type SinkSettableContext = AudioContext & { setSinkId?: (sink: SilentSink) => Promise<void> };

const SILENT_SINK: SilentSink = { type: "none" };
let silentSinkFallbackLogged = false;

/**
 * An AudioContext for a graph that only captures or analyses audio. It renders
 * to Chromium's silent sink, so it never opens an output device. On a real
 * output, a running context whose graph holds an AnalyserNode or AudioWorkletNode
 * with an unconnected output keeps the device's stream started (Chromium skips
 * its silence release while such a node exists, even after it is disconnected),
 * which on Windows holds the audio driver's power request and blocks sleep (#2270).
 *
 * With no device to pace it, the silent sink renders on a normal-priority timer,
 * and audio is lost for good when that timer runs a whole buffer late. "playback"
 * lengthens the buffer from about 10 ms to 20 ms on Windows, and to 32 ms on macOS
 * and Linux at 16 kHz, so a busy CPU rarely costs any speech.
 */
export function createCaptureAudioContext(options: AudioContextOptions = {}): AudioContext {
  const captureOptions: AudioContextOptions = { latencyHint: "playback", ...options };
  try {
    return new AudioContext({ ...captureOptions, sinkId: SILENT_SINK } as CaptureContextOptions);
  } catch (error) {
    if (!silentSinkFallbackLogged) {
      silentSinkFallbackLogged = true;
      logger.debug(
        "Silent-sink AudioContext unavailable, detaching after creation",
        { error: error instanceof Error ? error.message : String(error) },
        "audio"
      );
    }
    const ctx = new AudioContext(captureOptions) as SinkSettableContext;
    try {
      ctx.setSinkId?.(SILENT_SINK)?.catch?.(() => {});
    } catch {
      // Stays on the default output, as every context did before.
    }
    return ctx;
  }
}

export function closeAudioContextQuietly(ctx: AudioContext | null | undefined): void {
  if (ctx && ctx.state !== "closed") {
    ctx.close?.().catch?.(() => {});
  }
}

/**
 * Bound `AudioContext.suspend()`: resolves `true` once the context has
 * suspended (or has nothing to suspend), `false` if it fails or the suspend is
 * still pending when the timeout expires.
 */
export async function suspendAudioContextWithTimeout(
  ctx: AudioContext | null | undefined,
  timeoutMs = 1000
): Promise<boolean> {
  if (!ctx || typeof ctx.suspend !== "function") return true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve(ctx.suspend()).then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Bound `AudioContext.resume()` so a wedged audio route (such as a Bluetooth
 * A2DP <-> HFP transition) cannot stall recording startup or audio cues forever.
 */
export async function resumeAudioContextWithTimeout(
  ctx: AudioContext | null | undefined,
  timeoutMs = 1000
): Promise<boolean> {
  if (!ctx || typeof ctx.resume !== "function") return false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve(ctx.resume()).then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
