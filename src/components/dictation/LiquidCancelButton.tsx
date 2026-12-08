import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "../icons";
import { cn } from "../lib/utils";
import { emergenceBlend, traceFusedOutline } from "./liquidFusion";
import type { VoicePillState } from "./VoicePill";
import { LISTENING_ENTRANCE_TIMING, VOICE_PILL_CANCEL } from "../../helpers/voicePillPresentation";

const { size: CANCEL_BUTTON_SIZE, gap: CANCEL_BUTTON_GAP } = VOICE_PILL_CANCEL;
const EMERGENCE_MS = 280;
// The pill's chrome fade (VoicePill's inline 220ms background/border/shadow
// transition, mirrored by .liquid-cancel-skin's fill/stroke) — change together.
const CHROME_HANDOFF_MS = 220;

// cubic-bezier(0.2, 0, 0, 1) — the house motion curve, solved numerically so
// this rAF-driven emergence matches the CSS transitions around it.
function houseEase(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = x;
  for (let i = 0; i < 24; i++) {
    const inv = 1 - u;
    const bx = 0.6 * u * inv * inv + u * u * u;
    if (bx < x) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  const inv = 1 - u;
  return 3 * inv * u * u + u * u * u;
}

/** Drives the cancel button's emergence progress: 0 = swallowed by the pill,
 *  1 = at rest beside it. Reversing mid-flight resumes from the current value. */
function useCancelEmergence(visible: boolean): number {
  const [t, setT] = useState(visible ? 1 : 0);
  const raf = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const target = visible ? 1 : 0;
    const from = tRef.current;
    if (from === target) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const duration = reduced ? 1 : EMERGENCE_MS * Math.abs(target - from);
    let start = 0;
    const step = (now: number) => {
      if (!start) start = now;
      const p = Math.min(1, (now - start) / duration);
      setT(from + (target - from) * houseEase(p));
      if (p < 1) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [visible]);

  return t;
}

interface FootprintTween {
  fromW: number;
  fromH: number;
  toW: number;
  toH: number;
  startedAt: number;
}

function sampleFootprintTween(tween: FootprintTween, now: number) {
  if (tween.startedAt === 0 || (tween.fromW === tween.toW && tween.fromH === tween.toH)) {
    return { w: tween.toW, h: tween.toH, done: true };
  }
  const p = Math.min(
    1,
    Math.max(0, (now - tween.startedAt) / LISTENING_ENTRANCE_TIMING.expansionMs)
  );
  const e = houseEase(p);
  return {
    w: tween.fromW + (tween.toW - tween.fromW) * e,
    h: tween.fromH + (tween.toH - tween.fromH) * e,
    done: p >= 1,
  };
}

/** Chases the pill footprint contract with the pill's own width/height
 *  transition (VOICE_PILL_GROW_TRANSITION: expansionMs on the house curve),
 *  so the skin never snaps while the real pill is mid-flight between
 *  footprints — the entrance's logo hold → compact expansion and the
 *  compact → thinking collapse at stop. The tween timestamps are always
 *  recorded, while the rAF React-state loop only runs when `active` so normal
 *  unhovered hotkey recordings pay zero extra renders while still picking up
 *  the exact in-between size if the user hovers mid-flight. */
function usePillFootprintTween(
  width: number,
  height: number,
  active: boolean
): { w: number; h: number } {
  const [size, setSize] = useState({ w: width, h: height });
  const raf = useRef(0);
  const tweenRef = useRef<FootprintTween>({
    fromW: width,
    fromH: height,
    toW: width,
    toH: height,
    startedAt: 0,
  });

  useEffect(() => {
    const now = performance.now();
    const current = sampleFootprintTween(tweenRef.current, now);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (tweenRef.current.toW !== width || tweenRef.current.toH !== height) {
      tweenRef.current = {
        fromW: current.w,
        fromH: current.h,
        toW: width,
        toH: height,
        startedAt: reduced ? 0 : now,
      };
    }

    if (!active) return undefined;

    const initial = sampleFootprintTween(tweenRef.current, now);
    setSize((prev) =>
      prev.w === initial.w && prev.h === initial.h ? prev : { w: initial.w, h: initial.h }
    );
    if (initial.done) return undefined;

    const step = (frameNow: number) => {
      const next = sampleFootprintTween(tweenRef.current, frameNow);
      setSize({ w: next.w, h: next.h });
      if (!next.done) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [width, height, active]);

  return size;
}

interface LiquidCancelButtonProps {
  visible: boolean;
  /** Fused mode draws the liquid skin and the pill goes headless; plain mode
   *  (inside the Live Transcript panel, where the pill is already headless)
   *  keeps the classic bordered circle and only animates scale/fade. */
  fused: boolean;
  /** Footprint targets, not rendered sizes: the pill transitions between the
   *  footprints and the skin tweens its geometry to match (usePillFootprintTween). */
  pillWidth: number;
  pillHeight: number;
  /** The pill state the skin replaces; keys the skin's stroke/fill to the
   *  pill's own chrome via .liquid-cancel-skin[data-pill-state] CSS. */
  pillState: VoicePillState;
  ariaLabel: string;
  onCancel: () => void;
  /** Fires when the fused skin starts/stops owning the pill surface, so the
   *  pill can go headless without the parent re-rendering every rAF frame. */
  onFusedSkinChange?: (active: boolean) => void;
}

export function LiquidCancelButton({
  visible,
  fused,
  pillWidth,
  pillHeight,
  pillState,
  ariaLabel,
  onCancel,
  onFusedSkinChange,
}: LiquidCancelButtonProps) {
  // The 60fps emergence lives here so only this leaf re-renders per frame.
  const t = useCancelEmergence(visible);
  const skinActive = fused && t > 0;
  const [skinLingers, setSkinLingers] = useState(false);
  const pillSize = usePillFootprintTween(
    pillWidth,
    pillHeight,
    fused && (visible || skinActive || skinLingers)
  );
  const notifyRef = useRef(onFusedSkinChange);
  notifyRef.current = onFusedSkinChange;
  const skinWasActiveRef = useRef(false);
  useLayoutEffect(() => {
    notifyRef.current?.(skinActive);
    const wasActive = skinWasActiveRef.current;
    skinWasActiveRef.current = skinActive;
    if (skinActive) {
      setSkinLingers(false);
      return undefined;
    }
    if (!wasActive) return undefined;
    // Releasing the surface fades the pill's own chrome back in over
    // CHROME_HANDOFF_MS. The swallowed skin (t=0) is geometry-identical to
    // the bare pill, so keep painting it underneath until that fade lands —
    // unmounting it mid-fade dips the capsule to the faded chrome. (Fuse-in
    // is masked the same way for free: the skin mounts under the pill's
    // still-painted chrome as it fades out.)
    setSkinLingers(true);
    const timer = setTimeout(() => setSkinLingers(false), CHROME_HANDOFF_MS + 40);
    return () => clearTimeout(timer);
  }, [skinActive]);

  const slotWidth = t * (CANCEL_BUTTON_GAP + CANCEL_BUTTON_SIZE);
  // The fused bud overlaps the pill until its slot is at least one button wide,
  // so it stays inert until it clears. Plain mode scales in on its own hit area
  // and is the panel's persistent discard control — it must be clickable at
  // mount, as it was before the emergence motion existed.
  const buttonInteractive = visible && (!fused || slotWidth >= CANCEL_BUTTON_SIZE);
  const showSkin = skinActive || (fused && skinLingers);
  const outline = useMemo(() => {
    if (!showSkin) return null;
    return traceFusedOutline(
      {
        pill: { w: pillSize.w, h: pillSize.h },
        circle: {
          cx: pillSize.w + slotWidth - CANCEL_BUTTON_SIZE / 2,
          cy: pillSize.h / 2,
          r: CANCEL_BUTTON_SIZE / 2,
        },
      },
      { k: emergenceBlend(t) }
    );
  }, [showSkin, t, pillSize, slotWidth]);

  if (t <= 0 && !skinLingers) return null;

  return (
    <div className="relative shrink-0" style={{ width: slotWidth, height: CANCEL_BUTTON_SIZE }}>
      {outline && (
        <svg
          aria-hidden="true"
          className="liquid-cancel-skin absolute"
          data-pill-state={pillState}
          viewBox={`${outline.minX} ${outline.minY} ${outline.width} ${outline.height}`}
          style={{
            left: outline.minX - pillSize.w,
            top: outline.minY - (pillSize.h - CANCEL_BUTTON_SIZE) / 2,
            width: outline.width,
            height: outline.height,
            zIndex: -1,
          }}
        >
          <path d={outline.d} strokeWidth="1" />
        </svg>
      )}
      <button
        type="button"
        aria-label={ariaLabel}
        aria-hidden={!buttonInteractive || undefined}
        disabled={!buttonInteractive}
        tabIndex={buttonInteractive ? undefined : -1}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }}
        className={cn(
          "absolute right-0 top-0 flex items-center justify-center rounded-full text-secondary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40",
          !fused &&
            "border border-default/55 bg-surface-secondary shadow-sm hover:bg-surface-tertiary",
          !buttonInteractive && "pointer-events-none"
        )}
        style={{
          // Sized from the shared contract, not a utility class: the skin traces
          // its circle at CANCEL_BUTTON_SIZE / 2, so a literal here would let the
          // outline and the real control drift apart.
          width: CANCEL_BUTTON_SIZE,
          height: CANCEL_BUTTON_SIZE,
          // The glyph surfaces once the bud is mostly out; plain mode just
          // scales in with the slot.
          opacity: fused ? Math.max(0, (t - 0.35) / 0.65) : t,
          transform: fused ? undefined : `scale(${t})`,
        }}
      >
        <X size={13} strokeWidth={2.5} aria-hidden="true" />
      </button>
    </div>
  );
}
