import React, { useEffect, useRef } from "react";
import { cn } from "../lib/utils";
import {
  createWaveformLevelTracker,
  WAVEFORM_BAR_GAP_PX,
  WAVEFORM_BAR_MIN_PX,
  WAVEFORM_BAR_PITCH_PX,
  WAVEFORM_EDGE_FADE_LEFT_PX,
  WAVEFORM_EDGE_FADE_RIGHT_PX,
  WAVEFORM_LANE_WIDTH_PX,
  WAVEFORM_PLACEHOLDER_OPACITY,
  WAVEFORM_QUIET_OPACITY,
  WAVEFORM_SCROLL_SPEED_PX_PER_SEC,
  WAVEFORM_TRACK_BAR_COUNT,
  type WaveformBarSample,
} from "./waveformMath";

interface PillWaveformProps {
  /** Returns the current input level (0..~1) or null when no signal source exists. */
  getLevel: () => number | null;
  /** While true the tape glides smoothly left with live levels; false freezes the wave. */
  active: boolean;
  className?: string;
}

const PLACEHOLDER_SAMPLE: WaveformBarSample = {
  normalized: 0,
  heightPx: WAVEFORM_BAR_MIN_PX,
  opacity: WAVEFORM_PLACEHOLDER_OPACITY,
};

const RECORDED_SILENCE_SAMPLE: WaveformBarSample = {
  normalized: 0,
  heightPx: WAVEFORM_BAR_MIN_PX,
  opacity: WAVEFORM_QUIET_OPACITY,
};

const EDGE_FADE_MASK = `linear-gradient(to right, transparent 0px, black ${WAVEFORM_EDGE_FADE_LEFT_PX}px, black calc(100% - ${WAVEFORM_EDGE_FADE_RIGHT_PX}px), transparent 100%)`;

/**
 * Continuous tape-glide waveform: 2px rounded bars with 2px gaps lock their
 * peak height before entering the right edge and glide smoothly left on a
 * GPU-composited conveyor track. Unrecorded placeholder dots sit dim and are
 * pushed left by brighter recorded samples so live capture reads immediately.
 */
export function PillWaveform({ getLevel, active, className }: PillWaveformProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const barRefs = useRef<(HTMLDivElement | null)[]>([]);
  const samplesRef = useRef<WaveformBarSample[]>([]);

  useEffect(() => {
    if (!active) return;

    const tracker = createWaveformLevelTracker();
    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const pitchDurationSec = WAVEFORM_BAR_PITCH_PX / WAVEFORM_SCROLL_SPEED_PX_PER_SEC;
    const entryThresholdPx = WAVEFORM_BAR_GAP_PX;
    const rightIndex = WAVEFORM_TRACK_BAR_COUNT - 1;

    const writeBar = (index: number, sample: WaveformBarSample) => {
      const bar = barRefs.current[index];
      if (!bar) return;
      bar.style.height = `${sample.heightPx}px`;
      bar.style.opacity = String(sample.opacity);
    };

    const writeAllBars = () => {
      const samples = samplesRef.current;
      for (let i = 0; i < samples.length; i += 1) {
        writeBar(i, samples[i]);
      }
    };

    samplesRef.current = new Array(WAVEFORM_TRACK_BAR_COUNT).fill(PLACEHOLDER_SAMPLE);
    writeAllBars();
    if (trackRef.current) {
      trackRef.current.style.transform = "translate3d(0px, 0, 0)";
    }

    let frame = 0;
    let lastNow = 0;
    // Start just before the entry threshold so the opening syllable appears
    // immediately instead of waiting half a pitch.
    let subpx = reducedMotion ? 0 : entryThresholdPx - 0.1;
    let rightBarLocked = false;
    let pendingPeak: number | null = null;
    let reducedAccumSec = 0;

    const commitSample = () => {
      const sample = tracker.next(pendingPeak, pitchDurationSec);
      pendingPeak = null;
      return sample;
    };

    const paint = (now: number) => {
      const dtSec = lastNow === 0 ? 1 / 60 : Math.min(0.25, Math.max(0, (now - lastNow) / 1000));
      lastNow = now;

      const current = getLevel();
      if (current !== null) {
        pendingPeak = pendingPeak === null ? current : Math.max(pendingPeak, current);
      }

      if (reducedMotion) {
        reducedAccumSec += dtSec;
        if (reducedAccumSec >= pitchDurationSec) {
          reducedAccumSec %= pitchDurationSec;
          samplesRef.current.shift();
          samplesRef.current.push(commitSample());
          writeAllBars();
        }
      } else {
        subpx += WAVEFORM_SCROLL_SPEED_PX_PER_SEC * dtSec;

        if (!rightBarLocked && subpx >= entryThresholdPx) {
          const sample = commitSample();
          samplesRef.current[rightIndex] = sample;
          writeBar(rightIndex, sample);
          rightBarLocked = true;
        }

        let shifted = false;
        while (subpx >= WAVEFORM_BAR_PITCH_PX) {
          subpx -= WAVEFORM_BAR_PITCH_PX;
          if (!rightBarLocked) {
            samplesRef.current[rightIndex] = commitSample();
          }
          samplesRef.current.shift();
          samplesRef.current.push(RECORDED_SILENCE_SAMPLE);
          rightBarLocked = false;
          shifted = true;

          if (subpx >= entryThresholdPx) {
            samplesRef.current[rightIndex] = commitSample();
            rightBarLocked = true;
          }
        }

        if (shifted) writeAllBars();
        if (trackRef.current) {
          trackRef.current.style.transform = `translate3d(${(-subpx).toFixed(2)}px, 0, 0)`;
        }
      }

      frame = requestAnimationFrame(paint);
    };

    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [active, getLevel]);

  return (
    <div
      className={cn("relative h-full overflow-hidden", className)}
      style={{
        width: WAVEFORM_LANE_WIDTH_PX,
        contain: "layout style",
        maskImage: EDGE_FADE_MASK,
        WebkitMaskImage: EDGE_FADE_MASK,
      }}
      aria-hidden="true"
    >
      <div
        ref={trackRef}
        data-waveform-track=""
        className="flex h-full items-center will-change-transform"
        style={{ gap: WAVEFORM_BAR_GAP_PX }}
      >
        {Array.from({ length: WAVEFORM_TRACK_BAR_COUNT }, (_, i) => (
          <div
            key={i}
            ref={(el) => {
              barRefs.current[i] = el;
            }}
            data-waveform-bar=""
            className="w-[2px] shrink-0 rounded-full bg-current"
            style={{ height: WAVEFORM_BAR_MIN_PX, opacity: WAVEFORM_PLACEHOLDER_OPACITY }}
          />
        ))}
      </div>
    </div>
  );
}
