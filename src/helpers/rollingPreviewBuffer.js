const { VAD_FRAME_MS, DEFAULT_VAD_MIN_SPEECH_FRAMES } = require("./sileroVadSession");
const { findQuietestEnergyWindow } = require("./parakeetSegmentation");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // PCM16
const BYTES_PER_SECOND = SAMPLE_RATE * BYTES_PER_SAMPLE;

const DEFAULT_PRE_ROLL_MS = 300;
const DEFAULT_PAUSE_COMMIT_MS = 600;
const DEFAULT_TRAILING_SILENCE_CAP_MS = 250;
// Stays inside Parakeet / Ribbon 1's 15 s single-window encoder envelope.
const DEFAULT_MAX_UTTERANCE_MS = 14000;
const DEFAULT_VALLEY_SEARCH_MS = 2000;
const DEFAULT_VALLEY_WINDOW_MS = 100;
const VALLEY_FRAME_MS = 20;

function pcmDurationMs(byteLength) {
  return (byteLength / BYTES_PER_SECOND) * 1000;
}

function alignEvenBytes(bytes) {
  return Math.max(0, bytes - (bytes % BYTES_PER_SAMPLE));
}

// Finds the quietest 100 ms energy valley in the trailing search window so a
// max-utterance rollover avoids cutting mid-syllable during continuous speech.
function findMaxUtteranceCutBytes(fullPcm, { valleySearchMs, valleyWindowMs }) {
  const frameBytes = alignEvenBytes(Math.round((VALLEY_FRAME_MS / 1000) * BYTES_PER_SECOND));
  const totalFrames = Math.floor(fullPcm.length / frameBytes);
  const valleyFrames = Math.max(1, Math.round(valleyWindowMs / VALLEY_FRAME_MS));
  const searchFrames = Math.max(valleyFrames, Math.round(valleySearchMs / VALLEY_FRAME_MS));
  if (totalFrames <= valleyFrames * 2) return fullPcm.length;

  const fromFrame = Math.max(1, totalFrames - searchFrames);
  const energies = new Float64Array(totalFrames - fromFrame);
  for (let i = 0; i < energies.length; i += 1) {
    const start = (fromFrame + i) * frameBytes;
    const end = start + frameBytes;
    let sumSq = 0;
    for (let off = start; off < end; off += BYTES_PER_SAMPLE) {
      const sample = fullPcm.readInt16LE(off) / 32768;
      sumSq += sample * sample;
    }
    energies[i] = sumSq;
  }

  const found = findQuietestEnergyWindow(energies, valleyFrames);
  if (!found) return fullPcm.length;
  return alignEvenBytes((fromFrame + found.midFrame) * frameBytes);
}

function dropLeadingBytes(entries, byteCount) {
  let remaining = alignEvenBytes(byteCount);
  let index = 0;
  while (index < entries.length && remaining > 0) {
    const entry = entries[index];
    if (entry.pcm.length <= remaining) {
      remaining -= entry.pcm.length;
      index += 1;
    } else {
      entries[index] = {
        ...entry,
        pcm: entry.pcm.subarray(remaining),
      };
      remaining = 0;
    }
  }
  if (index > 0) entries.splice(0, index);
}

/**
 * VAD-driven rolling utterance buffer for local live dictation preview.
 *
 * Instead of slicing audio rigidly every 1.5 s (which cuts words mid-syllable
 * and sends pure room-noise chunks to per-feature normalized models like Ribbon 1),
 * audio is classified incrementally by Silero VAD (or the acoustic fallback):
 * - Keeps a short pre-roll before speech onset so opening consonants stay intact.
 * - Re-decodes the active utterance in place so words refine smoothly without cuts.
 * - Commits on a natural pause (>= pauseCommitMs of non-speech), skipping a
 *   redundant re-decode when no new speech arrived since the last active decode.
 * - Rolls over cleanly at the quietest energy valley if continuous speech hits
 *   maxUtteranceMs without pausing.
 */
function createRollingPreviewBuffer(options = {}) {
  const preRollMs = options.preRollMs ?? DEFAULT_PRE_ROLL_MS;
  const pauseCommitMs = options.pauseCommitMs ?? DEFAULT_PAUSE_COMMIT_MS;
  const trailingSilenceCapMs = options.trailingSilenceCapMs ?? DEFAULT_TRAILING_SILENCE_CAP_MS;
  const maxUtteranceMs = options.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS;
  const valleySearchMs = options.valleySearchMs ?? DEFAULT_VALLEY_SEARCH_MS;
  const valleyWindowMs = options.valleyWindowMs ?? DEFAULT_VALLEY_WINDOW_MS;
  const minOnsetSpeechFrames = options.minOnsetSpeechFrames ?? DEFAULT_VAD_MIN_SPEECH_FRAMES;
  const preRollBytesCap = alignEvenBytes(Math.round((preRollMs / 1000) * BYTES_PER_SECOND));

  let entries = [];
  let totalBytes = 0;
  let hasSpeech = false;
  let onsetSpeechFrames = 0;
  let trailingSilenceMs = 0;
  let pauseReached = false;
  let dirty = false;
  let speechGeneration = 0;
  let lastDecodedSpeechGeneration = 0;
  let committedText = "";
  let activeText = "";

  function trimPreRoll() {
    while (entries.length > 1 && totalBytes - entries[0].pcm.length >= preRollBytesCap) {
      totalBytes -= entries.shift().pcm.length;
    }
  }

  function recomputeStateFromEntries() {
    totalBytes = 0;
    hasSpeech = false;
    onsetSpeechFrames = 0;
    trailingSilenceMs = 0;
    for (const entry of entries) {
      totalBytes += entry.pcm.length;
      if (entry.speechFrames > 0) {
        if (!hasSpeech) {
          onsetSpeechFrames += entry.speechFrames;
          if (onsetSpeechFrames >= minOnsetSpeechFrames) {
            hasSpeech = true;
          }
        }
        if (hasSpeech) {
          trailingSilenceMs = entry.trailingSilenceMs ?? 0;
        }
      } else if (hasSpeech) {
        trailingSilenceMs += pcmDurationMs(entry.pcm.length);
      } else if (entry.countsAsNonSpeech) {
        onsetSpeechFrames = 0;
      }
    }
    if (!hasSpeech) trimPreRoll();
    pauseReached = hasSpeech && trailingSilenceMs >= pauseCommitMs;
    dirty = hasSpeech;
  }

  function currentFullText() {
    return joinTranscriptSegments([committedText, activeText]);
  }

  function pushPcm(pcm, speechInfo = null) {
    if (!pcm || pcm.length < BYTES_PER_SAMPLE) return;
    const durationMs = pcmDurationMs(pcm.length);
    const isVad = speechInfo?.mode === "silero-vad";

    if (isVad) {
      const totalFrames = speechInfo.totalFrames || 0;
      const speechFrames = speechInfo.speechFrames || 0;

      if (totalFrames === 0) {
        // Sub-window packet (< 32 ms) still held in VAD remainder; keep audio without flipping state.
        entries.push({ pcm, speechFrames: 0, countsAsNonSpeech: false, trailingSilenceMs: 0 });
        totalBytes += pcm.length;
        if (!hasSpeech) trimPreRoll();
        return;
      }

      if (speechFrames > 0) {
        const trailingMs = (speechInfo.trailingNonSpeechFrames || 0) * VAD_FRAME_MS;
        if (!hasSpeech) {
          onsetSpeechFrames += speechFrames;
          if (onsetSpeechFrames >= minOnsetSpeechFrames) {
            hasSpeech = true;
          }
        }
        entries.push({
          pcm,
          speechFrames,
          countsAsNonSpeech: false,
          trailingSilenceMs: trailingMs,
        });
        totalBytes += pcm.length;
        if (hasSpeech) {
          trailingSilenceMs = trailingMs;
          pauseReached = false;
          speechGeneration += 1;
          dirty = true;
        } else {
          trimPreRoll();
        }
        return;
      }

      // VAD saw 0 speech frames across >= 1 window.
      if (hasSpeech) {
        const silenceDeltaMs = totalFrames * VAD_FRAME_MS;
        const previousSilence = trailingSilenceMs;
        trailingSilenceMs += silenceDeltaMs;
        if (previousSilence < trailingSilenceCapMs) {
          entries.push({
            pcm,
            speechFrames: 0,
            countsAsNonSpeech: true,
            trailingSilenceMs: silenceDeltaMs,
          });
          totalBytes += pcm.length;
          dirty = true;
        }
        if (trailingSilenceMs >= pauseCommitMs && !pauseReached) {
          pauseReached = true;
          dirty = true;
        }
        return;
      }

      onsetSpeechFrames = 0;
      entries.push({ pcm, speechFrames: 0, countsAsNonSpeech: true, trailingSilenceMs: 0 });
      totalBytes += pcm.length;
      trimPreRoll();
      return;
    }

    // RMS silence or synchronous acoustic fallback.
    const packetHasSpeech = Boolean(speechInfo?.hasSpeech);
    if (packetHasSpeech) {
      hasSpeech = true;
      onsetSpeechFrames = minOnsetSpeechFrames;
      trailingSilenceMs = 0;
      pauseReached = false;
      speechGeneration += 1;
      entries.push({
        pcm,
        speechFrames: minOnsetSpeechFrames,
        countsAsNonSpeech: false,
        trailingSilenceMs: 0,
      });
      totalBytes += pcm.length;
      dirty = true;
      return;
    }

    if (hasSpeech) {
      const previousSilence = trailingSilenceMs;
      trailingSilenceMs += durationMs;
      if (previousSilence < trailingSilenceCapMs) {
        entries.push({
          pcm,
          speechFrames: 0,
          countsAsNonSpeech: true,
          trailingSilenceMs: durationMs,
        });
        totalBytes += pcm.length;
        dirty = true;
      }
      if (trailingSilenceMs >= pauseCommitMs && !pauseReached) {
        pauseReached = true;
        dirty = true;
      }
      return;
    }

    onsetSpeechFrames = 0;
    entries.push({ pcm, speechFrames: 0, countsAsNonSpeech: true, trailingSilenceMs: 0 });
    totalBytes += pcm.length;
    trimPreRoll();
  }

  // If a natural pause was reached and no new speech arrived since the last
  // active decode already produced text, commit immediately with 0 ASR calls.
  function commitSettledIfReady() {
    if (!hasSpeech || !pauseReached || !activeText) return null;
    if (speechGeneration !== lastDecodedSpeechGeneration) return null;
    committedText = joinTranscriptSegments([committedText, activeText]);
    activeText = "";
    entries = [];
    totalBytes = 0;
    hasSpeech = false;
    onsetSpeechFrames = 0;
    trailingSilenceMs = 0;
    pauseReached = false;
    dirty = false;
    return {
      fullText: committedText,
      committed: true,
      changed: false,
      reusedActive: true,
    };
  }

  function takeDecodeSnapshot() {
    if (!dirty || !hasSpeech || entries.length === 0) return null;

    const hitMaxUtterance = !pauseReached && pcmDurationMs(totalBytes) >= maxUtteranceMs;
    const shouldCommit = pauseReached || hitMaxUtterance;
    const fullPcm = Buffer.concat(entries.map((entry) => entry.pcm));
    const consumedBytes = hitMaxUtterance
      ? findMaxUtteranceCutBytes(fullPcm, { valleySearchMs, valleyWindowMs })
      : fullPcm.length;
    const pcm = consumedBytes < fullPcm.length ? fullPcm.subarray(0, consumedBytes) : fullPcm;

    dirty = false;
    return {
      pcm,
      consumedBytes: pcm.length,
      shouldCommit,
      speechGeneration,
    };
  }

  function applyDecodeResult(snapshot, text) {
    const decoded = typeof text === "string" ? text.trim() : "";
    const previousFull = currentFullText();

    if (snapshot.shouldCommit) {
      if (decoded) {
        committedText = joinTranscriptSegments([committedText, decoded]);
      }
      dropLeadingBytes(entries, snapshot.consumedBytes);
      recomputeStateFromEntries();
      activeText = "";
      lastDecodedSpeechGeneration = snapshot.speechGeneration;
      return {
        fullText: committedText,
        committed: true,
        changed: committedText !== previousFull,
      };
    }

    if (decoded) {
      activeText = decoded;
      lastDecodedSpeechGeneration = snapshot.speechGeneration;
    }
    const fullText = currentFullText();
    return {
      fullText,
      committed: false,
      changed: fullText !== previousFull,
    };
  }

  function reset() {
    entries = [];
    totalBytes = 0;
    hasSpeech = false;
    onsetSpeechFrames = 0;
    trailingSilenceMs = 0;
    pauseReached = false;
    dirty = false;
    speechGeneration = 0;
    lastDecodedSpeechGeneration = 0;
    committedText = "";
    activeText = "";
  }

  return {
    pushPcm,
    commitSettledIfReady,
    takeDecodeSnapshot,
    applyDecodeResult,
    reset,
    getState: () => ({
      hasSpeech,
      pauseReached,
      trailingSilenceMs,
      totalBytes,
      committedText,
      activeText,
    }),
  };
}

module.exports = {
  BYTES_PER_SECOND,
  DEFAULT_PRE_ROLL_MS,
  DEFAULT_PAUSE_COMMIT_MS,
  DEFAULT_TRAILING_SILENCE_CAP_MS,
  DEFAULT_MAX_UTTERANCE_MS,
  createRollingPreviewBuffer,
};
