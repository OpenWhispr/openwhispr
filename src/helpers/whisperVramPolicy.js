// When a local whisper-server should give its GPU memory back to other apps, and
// when it may take it again (#3601). Pure, so the guard's timing can be tested.
//
// A server on the GPU is unloaded once free VRAM drops under minFreeMb, unless a
// dictation is recording or transcribing, or one ended less than holdAfterUseMs
// ago. It is loaded again once free VRAM has stayed at reloadFreeMb, and at least
// its own measured footprint above minFreeMb, for reloadAfterMs, so loading it
// can't push the GPU straight back under the line, and never while a dictation or
// transcription is under way. A dictation that starts loads it at once when
// there is room; the guard handles that outside this function.
const WHISPER_VRAM_DEFAULTS = Object.freeze({
  minFreeMb: 1024,
  reloadFreeMb: 3072,
  reloadAfterMs: 60_000,
  holdAfterUseMs: 60_000,
  sampleIntervalMs: 1000,
});

// Free VRAM the model needs before it is loaded again.
function whisperVramRoomMb(footprintMb = 0, config = WHISPER_VRAM_DEFAULTS) {
  return Math.max(config.reloadFreeMb, (footprintMb || 0) + config.minFreeMb);
}

function decideWhisperVramAction(
  {
    gpuServerRunning,
    unloaded,
    busy,
    now,
    holdUntil = 0,
    freeMb,
    roomSince = null,
    footprintMb = 0,
  },
  config = WHISPER_VRAM_DEFAULTS
) {
  if (!Number.isFinite(freeMb)) return { action: "none", roomSince };

  if (gpuServerRunning) {
    if (busy || now < holdUntil || freeMb >= config.minFreeMb) {
      return { action: "none", roomSince: null };
    }
    return { action: "unload", reason: "low-vram", roomSince: null };
  }

  if (!unloaded || busy) return { action: "none", roomSince: null };
  if (freeMb < whisperVramRoomMb(footprintMb, config)) return { action: "none", roomSince: null };
  const since = roomSince ?? now;
  if (now - since < config.reloadAfterMs) return { action: "none", roomSince: since };
  return { action: "reload", reason: "room-again", roomSince: null };
}

// One line of `nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits`.
function parseFreeVramMb(line) {
  const value = Number.parseInt(String(line).trim(), 10);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

module.exports = {
  WHISPER_VRAM_DEFAULTS,
  decideWhisperVramAction,
  parseFreeVramMb,
  whisperVramRoomMb,
};
