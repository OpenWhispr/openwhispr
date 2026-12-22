import logger from "./logger";
import { getSettings } from "../stores/settingsStore";
import { closeAudioContextQuietly, resumeAudioContextWithTimeout } from "./audioContext";

const START_NOTES = [523.25, 659.25];
const STOP_NOTES = [587.33, 440];
const DICTATION_TONE = { type: "sine", duration: 0.09, gap: 0.025, gain: 0.2 };
// A voice call opens on a low fifth rising (A3 to E4) and closes on it falling: deeper,
// longer and softer than dictation's blips. Triangle carries the low notes on laptop speakers.
const CALL_START_NOTES = [220, 329.63];
const CALL_END_NOTES = [329.63, 220];
const CALL_TONE = { type: "triangle", duration: 0.22, gap: 0.04, gain: 0.14 };
const NOTE_ATTACK_SECONDS = 0.015;
const WARM_CUE_OFFSET_SECONDS = 0.005;
// Newly created contexts (e.g. right after a Bluetooth A2DP -> HFP route
// switch) need a short lead-in so the output sink unmutes before note 1 fires.
const FRESH_CUE_OFFSET_SECONDS = 0.06;
const CUE_RESUME_TIMEOUT_MS = 600;
const MIN_GAIN = 0.0001;

let audioContext = null;
let deviceChangeBound = false;

const discardAudioContext = () => {
  closeAudioContextQuietly(audioContext);
  audioContext = null;
};

const bindDeviceChangeReset = () => {
  if (deviceChangeBound || typeof navigator === "undefined") return;
  const mediaDevices = navigator.mediaDevices;
  if (typeof mediaDevices?.addEventListener !== "function") return;
  mediaDevices.addEventListener("devicechange", discardAudioContext);
  deviceChangeBound = true;
};

const getAudioContextCtor = () => {
  if (typeof window === "undefined") return null;
  return window.AudioContext || window.webkitAudioContext || null;
};

const createFreshContext = () => {
  const AudioContextCtor = getAudioContextCtor();
  if (!AudioContextCtor) return null;
  bindDeviceChangeReset();
  audioContext = new AudioContextCtor();
  return audioContext;
};

const acquireRunningContext = async () => {
  let createdFresh = false;

  if (audioContext && audioContext.state !== "closed") {
    if (audioContext.state === "running") {
      return { context: audioContext, createdFresh: false };
    }
    const resumed = await resumeAudioContextWithTimeout(audioContext, CUE_RESUME_TIMEOUT_MS);
    if (resumed && audioContext.state === "running") {
      return { context: audioContext, createdFresh: false };
    }
    discardAudioContext();
  }

  const context = createFreshContext();
  if (!context) return null;
  createdFresh = true;

  if (context.state === "suspended" || context.state === "interrupted") {
    await resumeAudioContextWithTimeout(context, CUE_RESUME_TIMEOUT_MS);
  }

  return context.state === "running" ? { context, createdFresh } : null;
};

export const resumeContextIfNeeded = async () => {
  try {
    const acquired = await acquireRunningContext();
    return acquired?.context ?? null;
  } catch (error) {
    logger.debug(
      "Failed to initialize dictation cue audio context",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
    return null;
  }
};

const scheduleTone = (context, frequency, startTime, tone) => {
  const oscillator = context.createOscillator();
  const gainNode = context.createGain();
  const stopTime = startTime + tone.duration;

  oscillator.type = tone.type;
  oscillator.frequency.setValueAtTime(frequency, startTime);

  gainNode.gain.setValueAtTime(MIN_GAIN, startTime);
  gainNode.gain.linearRampToValueAtTime(tone.gain, startTime + NOTE_ATTACK_SECONDS);
  gainNode.gain.exponentialRampToValueAtTime(MIN_GAIN, stopTime);

  oscillator.connect(gainNode);
  gainNode.connect(context.destination);

  oscillator.start(startTime);
  oscillator.stop(stopTime + 0.01);
};

const isEnabled = () => getSettings().audioCuesEnabled;

const playCue = async (notes, tone = DICTATION_TONE) => {
  try {
    if (!isEnabled()) return;

    const acquired = await acquireRunningContext();
    if (!acquired) return;

    const offset = acquired.createdFresh ? FRESH_CUE_OFFSET_SECONDS : WARM_CUE_OFFSET_SECONDS;
    const baseTime = acquired.context.currentTime + offset;
    notes.forEach((frequency, index) => {
      const noteStart = baseTime + index * (tone.duration + tone.gap);
      scheduleTone(acquired.context, frequency, noteStart, tone);
    });
  } catch (error) {
    logger.debug(
      "Failed to play dictation cue",
      { error: error instanceof Error ? error.message : String(error) },
      "audio"
    );
  }
};

export const playStartCue = () => playCue(START_NOTES);

export const playStopCue = () => playCue(STOP_NOTES);

export const playCallStartCue = () => playCue(CALL_START_NOTES, CALL_TONE);

export const playCallEndCue = () => playCue(CALL_END_NOTES, CALL_TONE);
