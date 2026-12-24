import type { DesktopControlMode, DesktopRect } from "../types/desktopAgent";

export interface GuidePoint {
  x: number;
  y: number;
}

export interface GuideRenderedRing {
  kind: "ring";
  id: string;
  x: number;
  y: number;
  radius: number;
  label?: string;
  color: string;
}

export interface GuideRenderedBox {
  kind: "box";
  id: string;
  rect: DesktopRect;
  label?: string;
  color: string;
}

export interface GuideRenderedArrow {
  kind: "arrow";
  id: string;
  from: GuidePoint;
  to: GuidePoint;
  label?: string;
  color: string;
}

export interface GuideRenderedCallout {
  kind: "callout";
  id: string;
  anchor: GuidePoint;
  cardRect: DesktopRect;
  closeRect: DesktopRect;
  text: string;
  color: string;
}

export type GuideRenderedAnnotation =
  GuideRenderedRing | GuideRenderedBox | GuideRenderedArrow | GuideRenderedCallout;

export interface GuideOverlayPointer {
  visible: boolean;
  x: number;
  y: number;
  mode: DesktopControlMode;
  label?: string;
  pulsing?: boolean;
}

export interface GuideOverlaySnapshot {
  displayId: number | null;
  width: number;
  height: number;
  mode: DesktopControlMode;
  annotations: GuideRenderedAnnotation[];
  pointer: GuideOverlayPointer | null;
}

export interface GuideHitTestResult {
  interactive: boolean;
  hitId: string | null;
  hitKind: "dismiss_all" | "callout_close" | null;
}

export function rectContainsPoint(rect: DesktopRect, pt: GuidePoint): boolean {
  return (
    pt.x >= rect.x && pt.x <= rect.x + rect.width && pt.y >= rect.y && pt.y <= rect.y + rect.height
  );
}

/**
 * Outline-only hit-testing for the click-through Guide overlay:
 * - The interiors of `ring` and `box` annotations ALWAYS return `interactive: false`
 *   so mouse clicks pass straight through to the underlying application control.
 * - Only explicit interactive dismiss controls (`clearChipRect` and `callout.closeRect`)
 *   return `interactive: true`.
 */
export function hitTestGuideOverlay(
  pt: GuidePoint,
  annotations: readonly GuideRenderedAnnotation[],
  options: {
    clearChipRect?: DesktopRect | null;
    calloutCloseRects?: ReadonlyMap<string, DesktopRect> | Record<string, DesktopRect> | null;
  } = {}
): GuideHitTestResult {
  const { clearChipRect = null, calloutCloseRects = null } = options;

  if (clearChipRect && rectContainsPoint(clearChipRect, pt)) {
    return { interactive: true, hitId: null, hitKind: "dismiss_all" };
  }

  for (let i = annotations.length - 1; i >= 0; i -= 1) {
    const ann = annotations[i];
    if (ann.kind === "callout") {
      const measuredRect =
        calloutCloseRects instanceof Map
          ? calloutCloseRects.get(ann.id)
          : calloutCloseRects
            ? calloutCloseRects[ann.id]
            : undefined;
      const targetCloseRect =
        measuredRect && measuredRect.width > 0 && measuredRect.height > 0
          ? measuredRect
          : ann.closeRect;
      if (rectContainsPoint(targetCloseRect, pt)) {
        return { interactive: true, hitId: ann.id, hitKind: "callout_close" };
      }
    }
  }

  return { interactive: false, hitId: null, hitKind: null };
}
