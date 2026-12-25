const { MEETING_MIC_ACTIVITY_RMS, MEETING_SYSTEM_ACTIVITY_RMS } = require("../utils/audioUtils");

const SAMPLE_RATE = 24000;
const MAX_SYSTEM_PCM_HISTORY_MS = 6000;
const MAX_SYSTEM_HISTORY_MS = 30000;
const MAX_MIC_HISTORY_MS = 30000;
const PENDING_HISTORY_PADDING_MS = 1000;
const MIN_RMS = MEETING_MIC_ACTIVITY_RMS;
const BLEED_CHECK_MIN_RMS = 0.003;
const MIN_SYSTEM_RMS = MEETING_SYSTEM_ACTIVITY_RMS;
const MAX_LAG_MS = 500;
const MAX_SYSTEM_SAMPLES = Math.ceil(
  ((MAX_SYSTEM_PCM_HISTORY_MS + MAX_LAG_MS) / 1000) * SAMPLE_RATE
);
const SYSTEM_GAP_RESET_MS = 250;
const STALE_SYSTEM_RING_MS = 1000;
const BLEED_RECENT_WINDOW_MS = 30_000;
const CLEAN_SYSTEM_SPEECH_CLEAR_MS = 15_000;
const SYSTEM_PROBE_MIN_MS = 1500;
const LOCAL_SPEECH_HANGOVER_MS = 350;
const COARSE_DOWNSAMPLE = 4;
const FINE_REFINE_RADIUS_SAMPLES = 8;
const TOP_COARSE_CANDIDATES = 3;
const VOICE_BAND_FALLBACK_CORRELATION = 0.62;
const PARTIAL_WINDOW_MS = 600;
const FINAL_PADDING_MS = 500;
const CHUNK_MUTE_WINDOW_MS = 260;
const STRONG_BLEED_CORRELATION = 0.75;
const STRONG_BLEED_RESIDUAL = 0.32;
const STRONG_BLEED_EXPLAINED = 0.65;
const STRONG_BLEED_MIC_TO_SYSTEM_RATIO = 1.25;
const PARTIAL_BLEED_CORRELATION = 0.6;
const PARTIAL_BLEED_RESIDUAL = 0.45;
const PARTIAL_BLEED_EXPLAINED = 0.5;
const HIGH_CORRELATION_BLEED = 0.7;
const FINAL_BLEED_CORRELATION = 0.55;
const FINAL_BLEED_RESIDUAL = 0.48;
const FINAL_BLEED_EXPLAINED = 0.45;
const FINAL_BLEED_MIC_TO_SYSTEM_RATIO = 1.35;
const SYSTEM_VAD_TAIL_MS = 300;
const VAD_GATED_BLEED_CORRELATION = 0.4;
const VAD_GATED_BLEED_RESIDUAL = 0.6;
const VAD_GATED_BLEED_EXPLAINED = 0.35;
const VAD_GATED_SUSPECTED_SHARE = 0.3;
const DOUBLE_TALK_CORRELATION = 0.45;
const DOUBLE_TALK_EXPLAINED = 0.3;
const DOUBLE_TALK_RESIDUAL = 0.2;
const DOUBLE_TALK_MIC_TO_SYSTEM_RATIO = 1.16;

function computeRms(samples, length = samples.length) {
  if (!length) {
    return 0;
  }

  let sumSq = 0;
  for (let i = 0; i < length; i += 1) {
    sumSq += samples[i] * samples[i];
  }

  return Math.sqrt(sumSq / length);
}

function downsample4x(samples) {
  const outLength = Math.floor(samples.length / COARSE_DOWNSAMPLE);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const base = i * COARSE_DOWNSAMPLE;
    out[i] = (samples[base] + samples[base + 1] + samples[base + 2] + samples[base + 3]) * 0.25;
  }
  return out;
}

class MeetingEchoLeakDetector {
  // `oldestPendingAudioAt` is the start of the oldest audio still waiting for a
  // decode (Infinity when none): its echo check runs after the decode, so the
  // history it needs must outlive the backlog.
  constructor({ oldestPendingAudioAt = () => Infinity } = {}) {
    this._oldestPendingAudioAt = oldestPendingAudioAt;
    // Pre-allocated ring buffers avoid per-chunk Float32Array allocations.
    this._systemPcmRing = new Float32Array(MAX_SYSTEM_SAMPLES);
    this._scratchSamples = new Float32Array(4096);
    this._scratchSystemWindow = new Float32Array(0);
    this.reset();
  }

  _resetSystemRings() {
    this._systemPcmWritePos = 0;
    this._systemPcmCount = 0;
  }

  _expireStaleSystemRing(timestampMs) {
    if (
      this._lastSystemChunkEndMs !== null &&
      timestampMs - this._lastSystemChunkEndMs > STALE_SYSTEM_RING_MS
    ) {
      this._resetSystemRings();
    }
  }

  _recordBleedObserved(timestampMs) {
    this._doubleTalkStreak = 0;
    this._localSpeechStreak = 0;
    this._lastLocalSpeechAtMs = null;
    this.lastBleedObservedAtMs = timestampMs;
    this.cleanSystemSpeechSinceBleedMs = 0;
  }

  _hasRecentObservation(observedAtMs, nowMs, windowMs) {
    if (observedAtMs === null || nowMs - observedAtMs > windowMs) return false;
    return !(
      nowMs - observedAtMs > 2000 &&
      this.cleanSystemSpeechSinceBleedMs >= CLEAN_SYSTEM_SPEECH_CLEAR_MS
    );
  }

  reset() {
    this.systemHistory = [];
    this.micHistory = [];
    this._resetSystemRings();
    this._lastSystemChunkEndMs = null;
    this.lastBleedObservedAtMs = null;
    this.lastTextEchoObservedAtMs = null;
    this.cleanSystemSpeechSinceBleedMs = 0;
    this._doubleTalkStreak = 0;
    this._localSpeechStreak = 0;
    this._lastLocalSpeechAtMs = null;
    this.cumulativeSystemSpeechMs = 0;
    this._lastAudibleSystemAtMs = null;
  }

  recordConfirmedTextEcho(timestampMs = Date.now()) {
    this._recordBleedObserved(timestampMs);
    this.lastTextEchoObservedAtMs = timestampMs;
  }

  hasRecentLocalSpeech(nowMs = Date.now(), windowMs = LOCAL_SPEECH_HANGOVER_MS) {
    return (
      this._lastLocalSpeechAtMs !== null &&
      nowMs >= this._lastLocalSpeechAtMs &&
      nowMs - this._lastLocalSpeechAtMs <= windowMs
    );
  }

  hasRecentTextEcho(nowMs = Date.now(), windowMs = BLEED_RECENT_WINDOW_MS) {
    return this._hasRecentObservation(this.lastTextEchoObservedAtMs, nowMs, windowMs);
  }

  hasRecentBleed(nowMs = Date.now(), windowMs = BLEED_RECENT_WINDOW_MS) {
    return this._hasRecentObservation(this.lastBleedObservedAtMs, nowMs, windowMs);
  }

  hasProbedSystemAudio(minMs = SYSTEM_PROBE_MIN_MS) {
    return this.cumulativeSystemSpeechMs >= minMs;
  }

  _decodePcm16IntoScratch(buffer) {
    const sampleCount = buffer.length >> 1;
    if (sampleCount <= 0) return 0;
    if (this._scratchSamples.length < sampleCount) {
      this._scratchSamples = new Float32Array(sampleCount);
    }
    const out = this._scratchSamples;
    for (let i = 0; i < sampleCount; i += 1) {
      out[i] = buffer.readInt16LE(i * 2) / 32768;
    }
    return sampleCount;
  }

  _appendSystemPcm(samples, count) {
    const ring = this._systemPcmRing;
    const cap = ring.length;
    if (count >= cap) {
      ring.set(samples.subarray(count - cap, count), 0);
      this._systemPcmWritePos = 0;
      this._systemPcmCount = cap;
      return;
    }
    const firstPart = Math.min(count, cap - this._systemPcmWritePos);
    ring.set(samples.subarray(0, firstPart), this._systemPcmWritePos);
    if (firstPart < count) {
      ring.set(samples.subarray(firstPart, count), 0);
    }
    this._systemPcmWritePos = (this._systemPcmWritePos + count) % cap;
    this._systemPcmCount = Math.min(cap, this._systemPcmCount + count);
  }

  recordSystemChunk(buffer, timestampMs = Date.now()) {
    if (!buffer?.length) {
      return;
    }

    const sampleCount = this._decodePcm16IntoScratch(buffer);
    if (!sampleCount) {
      return;
    }

    const samples = this._scratchSamples;
    const rms = computeRms(samples, sampleCount);
    const durationMs = (sampleCount / SAMPLE_RATE) * 1000;

    if (
      this._lastSystemChunkEndMs !== null &&
      Math.abs(timestampMs - this._lastSystemChunkEndMs) > SYSTEM_GAP_RESET_MS
    ) {
      this._resetSystemRings();
    }
    this._appendSystemPcm(samples, sampleCount);
    this._lastSystemChunkEndMs = timestampMs + durationMs;
    if (rms >= MIN_SYSTEM_RMS) {
      // After >=10s of remote silence, output routing may have changed (e.g.
      // headphones unplugged), so re-probe with reference alignment on resumption.
      if (
        this._lastAudibleSystemAtMs !== null &&
        timestampMs - this._lastAudibleSystemAtMs >= 10_000
      ) {
        this.cumulativeSystemSpeechMs = 0;
      }
      this._lastAudibleSystemAtMs = timestampMs;
      this.cumulativeSystemSpeechMs += durationMs;
      if (this.lastBleedObservedAtMs !== null) {
        this.cleanSystemSpeechSinceBleedMs += durationMs;
      }
    }

    this.systemHistory.push({
      timestampMs,
      durationMs,
      rms,
    });

    this._trimHistory(timestampMs);
  }

  analyzeMicChunk(buffer, timestampMs = Date.now()) {
    if (!buffer?.length) {
      return null;
    }

    const sampleCount = this._decodePcm16IntoScratch(buffer);
    if (!sampleCount) {
      return null;
    }

    const samples = this._scratchSamples;
    const rms = computeRms(samples, sampleCount);
    const durationMs = (sampleCount / SAMPLE_RATE) * 1000;

    const analysis = {
      timestampMs,
      durationMs,
      rms,
      correlation: 0,
      residualRatio: 1,
      explainedRatio: 0,
      systemRms: 0,
      micToSystemRatio: null,
      state: "clean_local",
      shouldMute: false,
    };

    if (rms < MIN_RMS) {
      this._localSpeechStreak = 0;
      if (
        rms >= BLEED_CHECK_MIN_RMS &&
        this.isSystemSpeaking(timestampMs - durationMs, timestampMs)
      ) {
        this._expireStaleSystemRing(timestampMs);
        const maxLagSamples = this._maxLagSamples();
        if (this._systemPcmCount >= sampleCount + maxLagSamples) {
          const metrics = this._correlateRawPcmRing(samples, sampleCount, maxLagSamples);
          const micToSystemRatio =
            metrics.bestSystemRms > 0 ? metrics.micRms / metrics.bestSystemRms : null;
          if (
            this._isRenderBleedMetrics({
              correlation: metrics.bestCorr,
              residualRatio: metrics.bestResidualRatio,
              explainedRatio: metrics.bestExplainedRatio,
              systemRms: metrics.bestSystemRms,
              micToSystemRatio,
            })
          ) {
            this._recordBleedObserved(timestampMs);
          }
        }
      }
      this.micHistory.push(analysis);
      this._trimHistory(timestampMs);
      return analysis;
    }

    this._expireStaleSystemRing(timestampMs);

    const maxLagSamples = this._maxLagSamples();
    if (this._systemPcmCount < sampleCount + maxLagSamples) {
      this._localSpeechStreak = 0;
      analysis.state = "awaiting_reference";
      this.micHistory.push(analysis);
      this._trimHistory(timestampMs);
      return analysis;
    }

    // Use raw PCM + voice-band correlation as primary: 5 ms energy envelopes
    // false-trigger on independent two-talker speech with similar syllable cadence.
    const metrics = this._correlateRawPcmRing(samples, sampleCount, maxLagSamples);

    analysis.correlation = metrics.bestCorr;
    analysis.residualRatio = metrics.bestResidualRatio;
    analysis.explainedRatio = metrics.bestExplainedRatio;
    analysis.systemRms = metrics.bestSystemRms;
    analysis.micToSystemRatio =
      metrics.bestSystemRms > 0 ? metrics.micRms / metrics.bestSystemRms : null;
    analysis.state = this._resolveState(analysis);

    if (analysis.state === "suspected_render_bleed") {
      this._recordBleedObserved(timestampMs);
    } else if (analysis.state === "double_talk") {
      this._doubleTalkStreak += 1;
      this._localSpeechStreak += 1;
      if (this._localSpeechStreak >= 2) {
        this._lastLocalSpeechAtMs = timestampMs;
      }
      if (this._doubleTalkStreak >= 3) {
        this.lastBleedObservedAtMs = timestampMs;
        this.cleanSystemSpeechSinceBleedMs = 0;
      }
    } else {
      this._doubleTalkStreak = 0;
      this._localSpeechStreak += 1;
      this._lastLocalSpeechAtMs = timestampMs;
    }

    this.micHistory.push(analysis);
    this._trimHistory(timestampMs);
    analysis.shouldMute = this.shouldMuteMicChunk(analysis, timestampMs);
    return analysis;
  }

  _extractSystemPcmWindow(windowLen) {
    if (this._scratchSystemWindow.length < windowLen) {
      this._scratchSystemWindow = new Float32Array(windowLen);
    }
    const out = this._scratchSystemWindow.subarray(0, windowLen);
    const ring = this._systemPcmRing;
    const cap = ring.length;
    const startIdx = (this._systemPcmWritePos - windowLen + cap * 2) % cap;
    const firstPart = Math.min(windowLen, cap - startIdx);
    out.set(ring.subarray(startIdx, startIdx + firstPart), 0);
    if (firstPart < windowLen) {
      out.set(ring.subarray(0, windowLen - firstPart), firstPart);
    }
    return out;
  }

  _computeEnergy(samples) {
    let energy = 0;
    for (let i = 0; i < samples.length; i += 1) {
      energy += samples[i] * samples[i];
    }
    return energy;
  }

  _correlateRawPcmRing(samples, sampleCount, maxLagSamples) {
    const micSamples = samples.subarray(0, sampleCount);
    const energyMic = this._computeEnergy(micSamples);
    const micRms = Math.sqrt(energyMic / sampleCount);

    let bestCorr = 0;
    let bestResidualRatio = 1;
    let bestExplainedRatio = 0;
    let bestSystemRms = 0;

    const windowLen = Math.min(this._systemPcmCount, sampleCount + maxLagSamples);
    if (energyMic <= 0 || windowLen < sampleCount) {
      return { bestCorr, bestResidualRatio, bestExplainedRatio, bestSystemRms, micRms };
    }
    const systemWindow = this._extractSystemPcmWindow(windowLen);

    // Stage 1: coarse lag search on a 4x-downsampled copy, one step per four
    // samples (0.17 ms), so no delay falls between search points.
    const micLow = downsample4x(micSamples);
    const sysLow = downsample4x(systemWindow);
    const maxLagLow = Math.min(
      Math.floor(maxLagSamples / COARSE_DOWNSAMPLE),
      sysLow.length - micLow.length
    );
    const energyMicLow = this._computeEnergy(micLow);
    const topCoarse = [];

    if (micLow.length > 0 && energyMicLow > 0 && maxLagLow >= 0) {
      const sysLowPrefixSq = new Float64Array(sysLow.length + 1);
      for (let i = 0; i < sysLow.length; i += 1) {
        sysLowPrefixSq[i + 1] = sysLowPrefixSq[i] + sysLow[i] * sysLow[i];
      }

      for (let lagLow = 0; lagLow <= maxLagLow; lagLow += 1) {
        const startLow = sysLow.length - micLow.length - lagLow;
        if (startLow < 0) break;
        const energySysLow = sysLowPrefixSq[startLow + micLow.length] - sysLowPrefixSq[startLow];
        if (energySysLow <= 0) continue;

        let dotLow = 0;
        for (let i = 0; i < micLow.length; i += 1) {
          dotLow += micLow[i] * sysLow[startLow + i];
        }
        const corrLow = Math.abs(dotLow) / Math.sqrt(energyMicLow * energySysLow);
        if (corrLow <= 0) continue;

        if (
          topCoarse.length < TOP_COARSE_CANDIDATES ||
          corrLow > topCoarse[topCoarse.length - 1].corrLow
        ) {
          topCoarse.push({ lagLow, corrLow, dotLow, energySysLow, startLow });
          topCoarse.sort((a, b) => b.corrLow - a.corrLow);
          if (topCoarse.length > TOP_COARSE_CANDIDATES) topCoarse.pop();
        }
      }
    }

    // Stage 2: 1-sample fine refinement at 24 kHz around the top coarse peaks.
    const visitedLags = new Set();
    for (const candidatePeak of topCoarse) {
      const centerLag = candidatePeak.lagLow * COARSE_DOWNSAMPLE;
      const minLag = Math.max(0, centerLag - FINE_REFINE_RADIUS_SAMPLES);
      const maxLag = Math.min(maxLagSamples, centerLag + FINE_REFINE_RADIUS_SAMPLES);
      for (let lag = minLag; lag <= maxLag; lag += 1) {
        if (visitedLags.has(lag)) continue;
        visitedLags.add(lag);
        const start = systemWindow.length - sampleCount - lag;
        if (start < 0) continue;

        const candidate = systemWindow.subarray(start, start + sampleCount);
        const energySystem = this._computeEnergy(candidate);
        if (energySystem <= 0) continue;

        let dot = 0;
        for (let i = 0; i < sampleCount; i += 1) {
          dot += micSamples[i] * candidate[i];
        }

        const corr = Math.abs(dot) / Math.sqrt(energyMic * energySystem);
        if (corr <= bestCorr) continue;

        const alpha = dot / energySystem;
        let residualEnergy = 0;
        for (let i = 0; i < sampleCount; i += 1) {
          const residual = micSamples[i] - alpha * candidate[i];
          residualEnergy += residual * residual;
        }

        bestCorr = corr;
        bestResidualRatio = residualEnergy / energyMic;
        bestExplainedRatio = Math.max(0, Math.min(1, 1 - residualEnergy / energyMic));
        bestSystemRms = Math.sqrt(energySystem / candidate.length);
      }
    }

    // Voice-band (0–3 kHz) fallback when room reflections scramble >3 kHz phase
    // while fundamentals/formants strongly track the loudspeaker reference.
    if (
      bestCorr < PARTIAL_BLEED_CORRELATION &&
      topCoarse.length > 0 &&
      topCoarse[0].corrLow >= VOICE_BAND_FALLBACK_CORRELATION &&
      topCoarse[0].corrLow > bestCorr
    ) {
      const peak = topCoarse[0];
      const alphaLow = peak.dotLow / peak.energySysLow;
      let residualLow = 0;
      for (let i = 0; i < micLow.length; i += 1) {
        const diff = micLow[i] - alphaLow * sysLow[peak.startLow + i];
        residualLow += diff * diff;
      }
      bestCorr = peak.corrLow;
      bestResidualRatio = residualLow / energyMicLow;
      bestExplainedRatio = Math.max(0, Math.min(1, 1 - bestResidualRatio));
      const fullStart = Math.max(
        0,
        systemWindow.length - sampleCount - peak.lagLow * COARSE_DOWNSAMPLE
      );
      const fullCandidate = systemWindow.subarray(fullStart, fullStart + sampleCount);
      bestSystemRms = computeRms(fullCandidate);
    }

    return {
      bestCorr,
      bestResidualRatio,
      bestExplainedRatio,
      bestSystemRms,
      micRms,
    };
  }

  isMicProbablyRenderBleed(nowMs = Date.now()) {
    const recent = this.micHistory.filter(
      (entry) =>
        nowMs - entry.timestampMs <= PARTIAL_WINDOW_MS &&
        entry.rms >= MIN_RMS &&
        entry.state !== "awaiting_reference"
    );

    if (recent.length < 3) {
      return false;
    }

    const bleedMatches = recent.filter((entry) =>
      this._matchesBleedProfile(
        entry,
        PARTIAL_BLEED_CORRELATION,
        PARTIAL_BLEED_RESIDUAL,
        PARTIAL_BLEED_EXPLAINED
      )
    );
    if (bleedMatches.length < Math.ceil(recent.length * 0.8)) {
      return false;
    }

    const averageCorrelation =
      bleedMatches.reduce((sum, entry) => sum + entry.correlation, 0) / bleedMatches.length;
    const averageResidual =
      bleedMatches.reduce((sum, entry) => sum + entry.residualRatio, 0) / bleedMatches.length;
    const averageExplained =
      bleedMatches.reduce((sum, entry) => sum + entry.explainedRatio, 0) / bleedMatches.length;

    return (
      averageCorrelation >= HIGH_CORRELATION_BLEED ||
      (averageCorrelation >= PARTIAL_BLEED_CORRELATION &&
        averageResidual <= PARTIAL_BLEED_RESIDUAL &&
        averageExplained >= PARTIAL_BLEED_EXPLAINED)
    );
  }

  isSystemSpeaking(windowStartMs, windowEndMs = Date.now()) {
    for (let i = this.systemHistory.length - 1; i >= 0; i -= 1) {
      const entry = this.systemHistory[i];
      const entryEnd = entry.timestampMs + entry.durationMs;
      if (entryEnd < windowStartMs - SYSTEM_VAD_TAIL_MS) {
        break;
      }
      if (entry.rms >= MIN_SYSTEM_RMS && entry.timestampMs <= windowEndMs + SYSTEM_VAD_TAIL_MS) {
        return true;
      }
    }
    return false;
  }

  shouldSuppressMicSegment(startedAtMs, endedAtMs = Date.now()) {
    if (!startedAtMs) {
      return { suppress: false, reason: "missing_start" };
    }

    const windowStart = startedAtMs - FINAL_PADDING_MS;
    const windowEnd = endedAtMs + FINAL_PADDING_MS;
    const systemSpeaking = this.isSystemSpeaking(startedAtMs, endedAtMs);
    const relevant = this.micHistory.filter(
      (entry) =>
        entry.timestampMs + entry.durationMs >= windowStart &&
        entry.timestampMs <= windowEnd &&
        entry.state !== "awaiting_reference"
    );

    if (relevant.length < 2) {
      return { suppress: false, reason: "insufficient_signal" };
    }

    const doubleTalk = relevant.filter((entry) => entry.state === "double_talk");
    const bleedMatches = relevant.filter((entry) =>
      this._matchesBleedProfile(
        entry,
        FINAL_BLEED_CORRELATION,
        FINAL_BLEED_RESIDUAL,
        FINAL_BLEED_EXPLAINED
      )
    );
    const activeCleanLocal = relevant.filter(
      (entry) =>
        entry.rms >= MIN_RMS &&
        entry.systemRms >= MIN_SYSTEM_RMS &&
        entry.state === "clean_local" &&
        entry.residualRatio >= 1 - DOUBLE_TALK_EXPLAINED
    );
    const hasVerifiedLocalSpeech =
      doubleTalk.length > 0 ||
      (activeCleanLocal.length >= 3 && activeCleanLocal.length >= bleedMatches.length);

    const averageCorrelation =
      bleedMatches.length > 0
        ? bleedMatches.reduce((sum, entry) => sum + entry.correlation, 0) / bleedMatches.length
        : 0;
    const averageResidual =
      bleedMatches.length > 0
        ? bleedMatches.reduce((sum, entry) => sum + entry.residualRatio, 0) / bleedMatches.length
        : 1;
    const averageExplained =
      bleedMatches.length > 0
        ? bleedMatches.reduce((sum, entry) => sum + entry.explainedRatio, 0) / bleedMatches.length
        : 0;
    const averageMicToSystemRatio =
      bleedMatches.length > 0
        ? bleedMatches.reduce((sum, entry) => sum + (entry.micToSystemRatio || 0), 0) /
          bleedMatches.length
        : null;
    const hasBleedEvidence =
      bleedMatches.length > 0 &&
      (averageCorrelation >= HIGH_CORRELATION_BLEED ||
        (averageCorrelation >= PARTIAL_BLEED_CORRELATION &&
          averageResidual <= PARTIAL_BLEED_RESIDUAL &&
          averageExplained >= PARTIAL_BLEED_EXPLAINED));
    const bleedShare = bleedMatches.length / relevant.length;
    const shareGate = systemSpeaking ? VAD_GATED_SUSPECTED_SHARE : 0.6;
    const likelyRenderBleedShareGate = systemSpeaking ? VAD_GATED_SUSPECTED_SHARE : 0.4;
    const likelyRenderBleed = hasBleedEvidence && bleedShare >= likelyRenderBleedShareGate;

    if (doubleTalk.length > 0 && !likelyRenderBleed) {
      return {
        suppress: false,
        reason: "double_talk",
        hasBleedEvidence,
        likelyRenderBleed,
        averageCorrelation,
        averageResidual,
        averageExplained,
        averageMicToSystemRatio,
        bleedMatchCount: bleedMatches.length,
        sampleCount: relevant.length,
        systemSpeaking,
      };
    }

    if (bleedShare < shareGate) {
      return {
        suppress: false,
        reason: "mixed_signal",
        hasBleedEvidence,
        likelyRenderBleed,
        averageCorrelation,
        averageResidual,
        averageExplained,
        averageMicToSystemRatio,
        bleedMatchCount: bleedMatches.length,
        sampleCount: relevant.length,
        systemSpeaking,
      };
    }

    const corrGate = systemSpeaking ? VAD_GATED_BLEED_CORRELATION : FINAL_BLEED_CORRELATION;
    const residualGate = systemSpeaking ? VAD_GATED_BLEED_RESIDUAL : FINAL_BLEED_RESIDUAL;
    const explainedGate = systemSpeaking ? VAD_GATED_BLEED_EXPLAINED : FINAL_BLEED_EXPLAINED;

    const suppress =
      !hasVerifiedLocalSpeech &&
      averageCorrelation >= corrGate &&
      averageResidual <= residualGate &&
      averageExplained >= explainedGate &&
      (averageMicToSystemRatio == null ||
        averageMicToSystemRatio <= FINAL_BLEED_MIC_TO_SYSTEM_RATIO);

    return {
      suppress,
      hasBleedEvidence,
      likelyRenderBleed,
      systemSpeaking,
      reason: suppress ? "render_bleed" : hasVerifiedLocalSpeech ? "mixed_signal" : "weak_match",
      averageCorrelation,
      averageResidual,
      averageExplained,
      averageMicToSystemRatio,
      bleedMatchCount: bleedMatches.length,
      sampleCount: relevant.length,
    };
  }

  shouldMuteMicChunk(analysis, nowMs = Date.now()) {
    if (!analysis || analysis.state !== "suspected_render_bleed") {
      return false;
    }

    const recent = this.micHistory.filter(
      (entry) => nowMs - entry.timestampMs <= CHUNK_MUTE_WINDOW_MS && entry.rms >= MIN_RMS
    );

    if (
      recent.some(
        (entry) =>
          entry.state === "double_talk" ||
          (entry.state === "clean_local" && entry.systemRms >= MIN_SYSTEM_RMS)
      )
    ) {
      return false;
    }

    return (
      analysis.correlation >= STRONG_BLEED_CORRELATION &&
      analysis.residualRatio <= STRONG_BLEED_RESIDUAL &&
      analysis.explainedRatio >= STRONG_BLEED_EXPLAINED &&
      (analysis.micToSystemRatio == null ||
        analysis.micToSystemRatio <= STRONG_BLEED_MIC_TO_SYSTEM_RATIO)
    );
  }

  _isRenderBleedMetrics({
    correlation,
    residualRatio,
    explainedRatio,
    systemRms,
    micToSystemRatio,
  }) {
    return (
      systemRms >= MIN_SYSTEM_RMS &&
      correlation >= 0.6 &&
      residualRatio <= 0.45 &&
      explainedRatio >= 0.5 &&
      (micToSystemRatio == null || micToSystemRatio <= 1.3)
    );
  }

  _resolveState(analysis) {
    const { correlation, residualRatio, explainedRatio, rms, systemRms, micToSystemRatio } =
      analysis;

    if (rms < MIN_RMS || systemRms < MIN_SYSTEM_RMS) {
      return "clean_local";
    }

    if (this._isRenderBleedMetrics(analysis)) {
      return "suspected_render_bleed";
    }

    if (
      correlation >= DOUBLE_TALK_CORRELATION &&
      explainedRatio >= DOUBLE_TALK_EXPLAINED &&
      (residualRatio >= DOUBLE_TALK_RESIDUAL ||
        (micToSystemRatio != null && micToSystemRatio >= DOUBLE_TALK_MIC_TO_SYSTEM_RATIO))
    ) {
      return "double_talk";
    }

    return "clean_local";
  }

  _trimHistory(nowMs) {
    const pendingCutoff = this._oldestPendingAudioAt() - PENDING_HISTORY_PADDING_MS;
    const systemCutoff = Math.min(nowMs - MAX_SYSTEM_HISTORY_MS, pendingCutoff);
    const micCutoff = Math.min(nowMs - MAX_MIC_HISTORY_MS, pendingCutoff);

    while (this.systemHistory.length > 0 && this.systemHistory[0].timestampMs < systemCutoff) {
      this.systemHistory.shift();
    }

    while (this.micHistory.length > 0 && this.micHistory[0].timestampMs < micCutoff) {
      this.micHistory.shift();
    }
  }

  _matchesBleedProfile(entry, correlationGate, residualGate, explainedGate) {
    return (
      !!entry &&
      entry.rms >= MIN_RMS &&
      entry.systemRms >= MIN_SYSTEM_RMS &&
      entry.correlation >= correlationGate &&
      entry.residualRatio <= residualGate &&
      entry.explainedRatio >= explainedGate
    );
  }

  _maxLagSamples() {
    return Math.round((MAX_LAG_MS / 1000) * SAMPLE_RATE);
  }
}

module.exports = MeetingEchoLeakDetector;
