export function closeAudioContextQuietly(ctx: AudioContext | null | undefined): void {
  if (ctx && ctx.state !== "closed") {
    ctx.close?.().catch?.(() => {});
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
