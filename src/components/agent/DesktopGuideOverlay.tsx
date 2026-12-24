import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { MousePointer2, X } from "../icons";
import type { DesktopRect } from "../../types/desktopAgent";
import {
  hitTestGuideOverlay,
  type GuideOverlaySnapshot,
  type GuideRenderedAnnotation,
} from "../../utils/guideHitTest";

const CLEAR_CHIP_FALLBACK_WIDTH = 136;
const CLEAR_CHIP_HEIGHT = 32;
const CLEAR_CHIP_TOP = 16;

const LABEL_EDGE_THRESHOLD = 152;

function annotationOccupiesCorner(
  ann: GuideRenderedAnnotation,
  onLeft: boolean,
  viewportW: number
): boolean {
  const inX = (x: number) => (onLeft ? x < 188 : x > viewportW - 188);
  if (ann.kind === "ring") {
    return ann.y - ann.radius < 64 && inX(ann.x);
  }
  if (ann.kind === "box") {
    const cornerX = onLeft ? ann.rect.x : ann.rect.x + ann.rect.width;
    return ann.rect.y < 64 && inX(cornerX);
  }
  if (ann.kind === "callout") {
    const cornerX = onLeft ? ann.cardRect.x : ann.cardRect.x + ann.cardRect.width;
    return ann.cardRect.y < 64 && inX(cornerX);
  }
  return false;
}

function computeAnchoredPillPosition(
  anchorX: number,
  top: number,
  viewportW: number,
  anchorRadius = 0
): { style: { left?: number; right?: number; top: number }; centered: boolean } {
  if (anchorX < LABEL_EDGE_THRESHOLD) {
    return {
      style: { left: Math.max(8, Math.round(anchorX - anchorRadius)), top },
      centered: false,
    };
  }
  if (anchorX > viewportW - LABEL_EDGE_THRESHOLD) {
    return {
      style: {
        right: Math.max(8, Math.round(viewportW - (anchorX + anchorRadius))),
        top,
      },
      centered: false,
    };
  }
  return {
    style: { left: Math.round(anchorX), top },
    centered: true,
  };
}

function computeFallbackClearChipRect(
  viewportWidth: number,
  hasAnnotations: boolean,
  clearOnLeft: boolean
): DesktopRect | null {
  if (!hasAnnotations || viewportWidth <= 0) return null;
  return {
    x: clearOnLeft ? 16 : Math.max(12, viewportWidth - CLEAR_CHIP_FALLBACK_WIDTH - 16),
    y: CLEAR_CHIP_TOP,
    width: CLEAR_CHIP_FALLBACK_WIDTH,
    height: CLEAR_CHIP_HEIGHT,
  };
}

function toDesktopRect(domRect: DOMRect | undefined | null): DesktopRect | null {
  if (!domRect || domRect.width <= 0 || domRect.height <= 0) return null;
  return {
    x: domRect.left,
    y: domRect.top,
    width: domRect.width,
    height: domRect.height,
  };
}

function syncGuideOverlayTheme(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  let stored = "system";
  try {
    stored = window.localStorage?.getItem("theme") || "system";
  } catch {
    // ignore isolated storage errors
  }
  const prefersDark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const shouldBeDark = stored === "dark" || (stored !== "light" && prefersDark);
  document.documentElement.classList.toggle("dark", shouldBeDark);
}

/**
 * Full-display transparent click-through Guide & Pointer overlay (`?guide-overlay=true`).
 * Renders `ring`, `box`, `arrow`, and `callout` annotations plus the OpenWhispr Pointer.
 * Uses outline-only hit-testing so clicks inside `ring` and `box` pass straight through
 * to the underlying application.
 */
export function DesktopGuideOverlay(): ReactElement {
  const { t, i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<GuideOverlaySnapshot | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const clearBtnRef = useRef<HTMLButtonElement>(null);
  const interactiveRef = useRef(false);

  useEffect(() => {
    document.documentElement.dataset.guideOverlayWindow = "true";
    syncGuideOverlayTheme();

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onThemeChange = () => syncGuideOverlayTheme();
    mql?.addEventListener?.("change", onThemeChange);
    window.addEventListener("storage", onThemeChange);
    const offSetting = (
      window.electronAPI as
        { onSettingUpdated?: (cb: (data: { key?: string }) => void) => () => void } | undefined
    )?.onSettingUpdated?.((data) => {
      if (data?.key === "theme") syncGuideOverlayTheme();
    });

    const api = window.electronAPI?.desktopAgent;
    void api
      ?.getGuideState?.()
      .then((initial) => {
        if (initial) setSnapshot(initial);
      })
      .catch(() => {});

    const dispose = api?.onGuideOverlayState?.((next) => {
      setSnapshot(next);
    });

    return () => {
      dispose?.();
      offSetting?.();
      mql?.removeEventListener?.("change", onThemeChange);
      window.removeEventListener("storage", onThemeChange);
    };
  }, []);

  const annotations: readonly GuideRenderedAnnotation[] = useMemo(
    () => snapshot?.annotations ?? [],
    [snapshot?.annotations]
  );
  const viewportW = snapshot?.width || (typeof window !== "undefined" ? window.innerWidth : 1440);
  const viewportH = snapshot?.height || (typeof window !== "undefined" ? window.innerHeight : 900);
  const isRtl = i18n.dir(i18n.language) === "rtl";
  const defaultClearOnLeft = isRtl;
  const clearOnLeft = useMemo(() => {
    const defaultOccupied = annotations.some((ann) =>
      annotationOccupiesCorner(ann, defaultClearOnLeft, viewportW)
    );
    if (!defaultOccupied) return defaultClearOnLeft;
    const altOccupied = annotations.some((ann) =>
      annotationOccupiesCorner(ann, !defaultClearOnLeft, viewportW)
    );
    return altOccupied ? defaultClearOnLeft : !defaultClearOnLeft;
  }, [annotations, defaultClearOnLeft, viewportW]);

  const fallbackClearRect = useMemo(
    () => computeFallbackClearChipRect(viewportW, annotations.length > 0, clearOnLeft),
    [annotations.length, clearOnLeft, viewportW]
  );

  useEffect(() => {
    const onMouseMove = (ev: MouseEvent) => {
      const measuredClear = toDesktopRect(clearBtnRef.current?.getBoundingClientRect());
      const measuredDismiss = new Map<string, DesktopRect>();
      const dismissButtons = rootRef.current?.querySelectorAll("[data-guide-dismiss]") ?? [];
      for (const btn of Array.from(dismissButtons)) {
        const id = btn.getAttribute("data-guide-dismiss");
        const rc = toDesktopRect(btn.getBoundingClientRect());
        if (id && rc) {
          measuredDismiss.set(id, rc);
        }
      }

      const hit = hitTestGuideOverlay({ x: ev.clientX, y: ev.clientY }, annotations, {
        clearChipRect: measuredClear ?? fallbackClearRect,
        calloutCloseRects: measuredDismiss.size > 0 ? measuredDismiss : null,
      });
      if (hit.interactive !== interactiveRef.current) {
        interactiveRef.current = hit.interactive;
        void window.electronAPI?.desktopAgent?.setGuideInteractive?.(hit.interactive);
      }
    };

    const onMouseLeave = () => {
      if (interactiveRef.current) {
        interactiveRef.current = false;
        void window.electronAPI?.desktopAgent?.setGuideInteractive?.(false);
      }
    };

    window.addEventListener("mousemove", onMouseMove, { passive: true });
    document.documentElement.addEventListener("mouseleave", onMouseLeave);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      document.documentElement.removeEventListener("mouseleave", onMouseLeave);
    };
  }, [annotations, fallbackClearRect]);

  const pointer = snapshot?.pointer?.visible ? snapshot.pointer : null;

  return (
    <div
      ref={rootRef}
      data-guide-overlay=""
      className="pointer-events-none fixed inset-0 overflow-hidden select-none"
      style={{ width: viewportW, height: viewportH }}
    >
      <svg
        width={viewportW}
        height={viewportH}
        viewBox={`0 0 ${viewportW} ${viewportH}`}
        className="pointer-events-none absolute inset-0"
      >
        <defs>
          <marker
            id="openwhispr-guide-arrowhead"
            markerWidth="10"
            markerHeight="10"
            refX="8"
            refY="5"
            orient="auto"
          >
            <path d="M0,1 L9,5 L0,9 Z" fill="context-stroke" />
          </marker>
        </defs>

        {annotations.map((ann) => {
          if (ann.kind === "ring") {
            return (
              <g key={ann.id} data-guide-annotation={ann.id} data-guide-kind="ring">
                <circle
                  cx={ann.x}
                  cy={ann.y}
                  r={ann.radius + 5}
                  fill="none"
                  stroke={ann.color}
                  strokeOpacity={0.22}
                  strokeWidth={6}
                />
                <circle
                  cx={ann.x}
                  cy={ann.y}
                  r={ann.radius}
                  fill="none"
                  stroke="rgba(255,255,255,0.85)"
                  strokeWidth={4.5}
                />
                <circle
                  cx={ann.x}
                  cy={ann.y}
                  r={ann.radius}
                  fill="none"
                  stroke={ann.color}
                  strokeWidth={2.5}
                />
              </g>
            );
          }

          if (ann.kind === "box") {
            return (
              <g key={ann.id} data-guide-annotation={ann.id} data-guide-kind="box">
                <rect
                  x={ann.rect.x - 2}
                  y={ann.rect.y - 2}
                  width={ann.rect.width + 4}
                  height={ann.rect.height + 4}
                  rx={8}
                  fill="none"
                  stroke={ann.color}
                  strokeOpacity={0.22}
                  strokeWidth={5}
                />
                <rect
                  x={ann.rect.x}
                  y={ann.rect.y}
                  width={ann.rect.width}
                  height={ann.rect.height}
                  rx={6}
                  fill="none"
                  stroke="rgba(255,255,255,0.85)"
                  strokeWidth={4}
                />
                <rect
                  x={ann.rect.x}
                  y={ann.rect.y}
                  width={ann.rect.width}
                  height={ann.rect.height}
                  rx={6}
                  fill="none"
                  stroke={ann.color}
                  strokeWidth={2}
                />
              </g>
            );
          }

          if (ann.kind === "arrow") {
            return (
              <g key={ann.id} data-guide-annotation={ann.id} data-guide-kind="arrow">
                <line
                  x1={ann.from.x}
                  y1={ann.from.y}
                  x2={ann.to.x}
                  y2={ann.to.y}
                  stroke="rgba(255,255,255,0.85)"
                  strokeWidth={5}
                  strokeLinecap="round"
                />
                <line
                  x1={ann.from.x}
                  y1={ann.from.y}
                  x2={ann.to.x}
                  y2={ann.to.y}
                  stroke={ann.color}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  markerEnd="url(#openwhispr-guide-arrowhead)"
                />
              </g>
            );
          }

          if (ann.kind === "callout") {
            return (
              <g key={`${ann.id}-dot`}>
                <circle cx={ann.anchor.x} cy={ann.anchor.y} r={6.5} fill="rgba(255,255,255,0.9)" />
                <circle cx={ann.anchor.x} cy={ann.anchor.y} r={5} fill={ann.color} />
              </g>
            );
          }

          return null;
        })}
      </svg>

      {/* Non-interactive floating labels for ring, box, and arrow */}
      {annotations.map((ann) => {
        if (ann.kind === "ring" && ann.label) {
          const top =
            ann.y - ann.radius >= 38
              ? ann.y - ann.radius - 30
              : Math.min(viewportH - 32, ann.y + ann.radius + 8);
          const pos = computeAnchoredPillPosition(ann.x, top, viewportW, ann.radius);
          return (
            <div
              key={`${ann.id}-label`}
              dir="auto"
              style={{ ...pos.style, backgroundColor: ann.color }}
              className={`pointer-events-none absolute max-w-72 truncate rounded-full px-2.5 py-0.5 text-xs font-medium text-white shadow-md${pos.centered ? " -translate-x-1/2" : ""}`}
            >
              {ann.label}
            </div>
          );
        }
        if (ann.kind === "box" && ann.label) {
          const top = ann.rect.y >= 32 ? ann.rect.y - 26 : ann.rect.y + ann.rect.height + 6;
          const boxNearRight = ann.rect.x > viewportW - 220;
          const posStyle = boxNearRight
            ? {
                right: Math.max(8, Math.round(viewportW - (ann.rect.x + ann.rect.width))),
                top,
              }
            : { left: Math.max(8, Math.round(ann.rect.x)), top };
          return (
            <div
              key={`${ann.id}-label`}
              dir="auto"
              style={{ ...posStyle, backgroundColor: ann.color }}
              className="pointer-events-none absolute max-w-72 truncate rounded-full px-2.5 py-0.5 text-xs font-medium text-white shadow-md"
            >
              {ann.label}
            </div>
          );
        }
        if (ann.kind === "arrow" && ann.label) {
          const midX = Math.round((ann.from.x + ann.to.x) / 2);
          const midY = Math.max(8, Math.round((ann.from.y + ann.to.y) / 2) - 14);
          const pos = computeAnchoredPillPosition(midX, midY, viewportW);
          return (
            <div
              key={`${ann.id}-label`}
              dir="auto"
              style={{ ...pos.style, backgroundColor: ann.color }}
              className={`pointer-events-none absolute max-w-72 truncate rounded-full px-2.5 py-0.5 text-xs font-medium text-white shadow-md${pos.centered ? " -translate-x-1/2" : ""}`}
            >
              {ann.label}
            </div>
          );
        }
        return null;
      })}

      {/* Callout cards with interactive dismiss button */}
      {annotations.map((ann) => {
        if (ann.kind !== "callout") return null;
        return (
          <div
            key={ann.id}
            data-guide-callout={ann.id}
            style={{
              left: ann.cardRect.x,
              top: ann.cardRect.y,
              width: ann.cardRect.width,
              minHeight: ann.cardRect.height,
              borderColor: ann.color,
            }}
            className="pointer-events-none absolute flex items-start gap-2 rounded-xl border bg-surface-primary/95 p-3 text-xs text-primary shadow-lg backdrop-blur-md"
          >
            <p dir="auto" className="flex-1 leading-relaxed">
              {ann.text}
            </p>
            <button
              type="button"
              data-guide-dismiss={ann.id}
              aria-label={t("agentWindow.desktopGuide.dismissAnnotation")}
              onClick={() => {
                interactiveRef.current = false;
                void window.electronAPI?.desktopAgent?.setGuideInteractive?.(false);
                void window.electronAPI?.desktopAgent?.dismissGuideAnnotation?.(ann.id);
              }}
              className="pointer-events-auto flex size-5.5 shrink-0 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary"
            >
              <X size={12} />
            </button>
          </div>
        );
      })}

      {/* Clear Guide chip (auto-sized for long locales, dodges active corner annotations) */}
      {annotations.length > 0 && (
        <button
          ref={clearBtnRef}
          type="button"
          data-guide-clear=""
          data-guide-clear-button="true"
          style={clearOnLeft ? { left: 16 } : { right: 16 }}
          onClick={() => {
            interactiveRef.current = false;
            void window.electronAPI?.desktopAgent?.setGuideInteractive?.(false);
            void window.electronAPI?.desktopAgent?.clearGuide?.();
          }}
          className="pointer-events-auto absolute top-4 z-10 flex h-8 items-center justify-center gap-1.5 rounded-full border border-default bg-surface-primary/95 px-3.5 text-xs font-medium whitespace-nowrap text-primary shadow-md backdrop-blur-md transition-colors hover:bg-surface-secondary"
        >
          <X size={12} className="shrink-0" />
          <span>{t("agentWindow.desktopGuide.clearAll")}</span>
        </button>
      )}

      {/* OpenWhispr Pointer indicator (Preview & Control target cue, coordinate-anchored in LTR & RTL) */}
      {pointer && (
        <div
          dir="ltr"
          data-openwhispr-pointer={pointer.mode}
          style={{ left: pointer.x, top: pointer.y }}
          className="pointer-events-none absolute transition-transform duration-150 ease-out"
        >
          {pointer.pulsing && (
            <span className="absolute -top-4 -left-4 size-8 animate-ping rounded-full bg-brand-solid/35" />
          )}
          <div className="flex size-6 -translate-x-3 -translate-y-3 items-center justify-center rounded-full bg-brand-solid text-white shadow-md">
            <MousePointer2 size={13} />
          </div>
          {pointer.label && (
            <span
              dir="auto"
              style={pointer.x > viewportW - 220 ? { right: 18 } : { left: 18 }}
              className="absolute -top-2.5 max-w-60 truncate rounded-full bg-brand-solid px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-white shadow-md"
            >
              {pointer.label}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
