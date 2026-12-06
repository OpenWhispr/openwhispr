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
 * Logo-matched continuous tape-glide waveform: 2px rounded bars (matching the
 * pill logo's stroke weight) with 2.5px gaps commit their peak height as they
 * enter the right edge and glide smoothly left at 22.5px/s (5 bars/sec, 200ms
 * per bar) on a GPU-composited conveyor track. Unrecorded dots start dim and
 * are pushed left by brighter recorded samples so live capture reads
 * immediately even during silence.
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
    // The offscreen buffer bar starts WAVEFORM_BAR_GAP_PX past the lane's right
    // edge, so it enters the visible lane once subpx reaches WAVEFORM_BAR_GAP_PX.
    const entryThresholdPx = WAVEFORM_BAR_GAP_PX;

    const writeAllBars = () => {
      const samples = samplesRef.current;
      for (let i = 0; i < samples.length; i += 1) {
        const bar = barRefs.current[i];
        if (!bar) continue;
        bar.style.height = `${samples[i].heightPx}px`;
        bar.style.opacity = String(samples[i].opacity);
      }
    };

    const writeRightBar = (sample: WaveformBarSample) => {
      const index = WAVEFORM_TRACK_BAR_COUNT - 1;
      samplesRef.current[index] = sample;
      const bar = barRefs.current[index];
      if (!bar) return;
      bar.style.height = `${sample.heightPx}px`;
      bar.style.opacity = String(sample.opacity);
    };

    // Start each recording with subtle pre-record placeholder dots — never
    // replay the previous session's frozen wave.
    samplesRef.current = new Array(WAVEFORM_TRACK_BAR_COUNT).fill(PLACEHOLDER_SAMPLE);
    writeAllBars();
    if (trackRef.current) {
      trackRef.current.style.transform = "translate3d(0px, 0, 0)";
    }

    let frame = 0;
    let lastNow = 0;
    // Start just before the right-edge entry threshold so the very first spoken
    // syllable enters the lane immediately without waiting half a pitch.
    let subpx = reducedMotion ? 0 : entryThresholdPx - 0.1;
    let rightBarLocked = false;
    let pendingPeak: number | null = null;
    let reducedAccumSec = 0;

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
          const nextSample = tracker.next(pendingPeak, pitchDurationSec);
          pendingPeak = null;
          samplesRef.current.shift();
          samplesRef.current.push(nextSample);
          writeAllBars();
        }
      } else {
        subpx += WAVEFORM_SCROLL_SPEED_PX_PER_SEC * dtSec;

        // Lock the entering offscreen right bar as it reaches the lane's right
        // edge so every visible bar keeps a fixed height while gliding left.
        if (!rightBarLocked && subpx >= entryThresholdPx) {
          const nextSample = tracker.next(pendingPeak, pitchDurationSec);
          pendingPeak = null;
          writeRightBar(nextSample);
          rightBarLocked = true;
        }

        let shifted = false;
        while (subpx >= WAVEFORM_BAR_PITCH_PX) {
          subpx -= WAVEFORM_BAR_PITCH_PX;
          if (!rightBarLocked) {
            const nextSample = tracker.next(pendingPeak, pitchDurationSec);
            pendingPeak = null;
            samplesRef.current[WAVEFORM_TRACK_BAR_COUNT - 1] = nextSample;
          }
          samplesRef.current.shift();
          samplesRef.current.push(RECORDED_SILENCE_SAMPLE);
          rightBarLocked = false;
          shifted = true;

          if (subpx >= entryThresholdPx) {
            const nextSample = tracker.next(pendingPeak, pitchDurationSec);
            pendingPeak = null;
            samplesRef.current[WAVEFORM_TRACK_BAR_COUNT - 1] = nextSample;
            rightBarLocked = true;
          }
        }

        if (shifted) {
          writeAllBars();
        }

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
