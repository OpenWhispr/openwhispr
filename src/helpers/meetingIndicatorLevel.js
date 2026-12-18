const { computePcm16Rms } = require("../utils/audioUtils");

// The macOS tap delivers system audio every 100 ms, so a ~50 ms send window
// often holds no chunk of a channel; its last level carries over until this
// long passes without one, then the channel reads as silent.
const MEETING_INDICATOR_LEVEL_HOLD_MS = 300;

// Raw meeting level for the floating pill: the loudest chunk RMS of either
// channel per send window. The pill's waveform tracker normalizes it, so no
// smoothing here. Timer-free; the owner feeds chunks and calls take() per send.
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
  const recordChunk = (source, buffer) => {
    if (source === "mic") {
      const rms = computePcm16Rms(buffer);
      if (rms > micWindowMax) micWindowMax = rms;
    } else if (source === "system") {
      const rms = computePcm16Rms(buffer);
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

  return { recordChunk, take, reset };
};

module.exports = { createMeetingIndicatorLevel, MEETING_INDICATOR_LEVEL_HOLD_MS };
