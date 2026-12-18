// The macOS tap delivers system audio every 100 ms, so a ~50 ms send window
// often holds no chunk of a channel; its last level carries over until this
// long passes without one, then the channel reads as silent.
const MEETING_INDICATOR_LEVEL_HOLD_MS = 300;

// Raw meeting level for the floating pill: the loudest chunk RMS of either
// channel per send window. The pill's waveform tracker normalizes it, so no
// smoothing here. Timer-free; the owner feeds each chunk's RMS and calls take()
// per send.
const createMeetingIndicatorLevel = ({ holdMs = MEETING_INDICATOR_LEVEL_HOLD_MS } = {}) => {
  // -1 marks a window with no chunk of that channel yet.
  let micWindowMax = -1;
  let systemWindowMax = -1;
  let micLevel = 0;
  let systemLevel = 0;
  let micAt = null;
  let systemAt = null;
  let lastTaken = null;

  // Hot path — runs for every live chunk of both channels.
  const recordRms = (source, rms) => {
    if (source === "mic") {
      if (rms > micWindowMax) micWindowMax = rms;
    } else if (source === "system") {
      if (rms > systemWindowMax) systemWindowMax = rms;
    }
  };

  // Returns the level for this window, or null when it would repeat silence.
  const take = (nowMs, micMuted) => {
    if (micWindowMax >= 0) {
      micLevel = micWindowMax;
      micAt = nowMs;
      micWindowMax = -1;
    }
    if (systemWindowMax >= 0) {
      systemLevel = systemWindowMax;
      systemAt = nowMs;
      systemWindowMax = -1;
    }
    const mic = !micMuted && micAt !== null && nowMs - micAt < holdMs ? micLevel : 0;
    const system = systemAt !== null && nowMs - systemAt < holdMs ? systemLevel : 0;
    const level = mic > system ? mic : system;
    if (level === 0 && lastTaken === 0) return null;
    lastTaken = level;
    return level;
  };

  const reset = () => {
    micWindowMax = -1;
    systemWindowMax = -1;
    micLevel = 0;
    systemLevel = 0;
    micAt = null;
    systemAt = null;
    lastTaken = null;
  };

  return { recordRms, take, reset };
};

// The renderer stamps a capture time only on audio it held while main
// connected; its live chunks carry none. Native capture stamps every chunk but
// has no renderer sender. Pass the capture time as the caller sent it.
const isStartupBacklogChunk = (sender, capturedAt) => sender != null && capturedAt != null;

module.exports = {
  createMeetingIndicatorLevel,
  isStartupBacklogChunk,
  MEETING_INDICATOR_LEVEL_HOLD_MS,
};
