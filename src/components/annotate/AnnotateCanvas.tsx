import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import type { AnnotateHistory, AnnotatePoint } from "./annotateModel.ts";
import { drawStroke, drawStrokes, type AnnotateSize, type CanvasLike } from "./annotateGeometry.ts";

interface AnnotateCanvasProps {
  /** The decoded screenshot, drawn once at its device-pixel size. */
  image: ImageBitmap | null;
  imagePx: AnnotateSize;
  /** The overlay's CSS size: the space strokes are recorded in. */
  viewSize: AnnotateSize;
  history: AnnotateHistory;
  disabled: boolean;
  /** The screenshot is on the canvas (main shows the window after the next frame). */
  onImageDrawn: () => void;
  onStrokeStart: (point: AnnotatePoint) => void;
  onStrokeMove: (points: AnnotatePoint[]) => void;
  onStrokeEnd: () => void;
  onStrokeCancel: () => void;
}

/**
 * Two stacked canvases: the screenshot underneath, and the ink above it, which
 * takes the pointer. The ink is redrawn from the history on every change, at
 * the screen's pixel density so lines stay sharp.
 */
export default function AnnotateCanvas({
  image,
  imagePx,
  viewSize,
  history,
  disabled,
  onImageDrawn,
  onStrokeStart,
  onStrokeMove,
  onStrokeEnd,
  onStrokeCancel,
}: AnnotateCanvasProps): ReactElement {
  const imageRef = useRef<HTMLCanvasElement | null>(null);
  const inkRef = useRef<HTMLCanvasElement | null>(null);
  const activePointer = useRef<number | null>(null);
  const onImageDrawnRef = useRef(onImageDrawn);
  onImageDrawnRef.current = onImageDrawn;

  useLayoutEffect(() => {
    const canvas = imageRef.current;
    if (!canvas || !image) return;
    canvas.width = imagePx.width;
    canvas.height = imagePx.height;
    const ctx = canvas.getContext("2d");
    // Without a context nothing is painted, and main's paint timeout ends the session.
    if (!ctx) return;
    ctx.drawImage(image, 0, 0, imagePx.width, imagePx.height);
    onImageDrawnRef.current();
  }, [image, imagePx.width, imagePx.height]);

  useEffect(() => {
    const canvas = inkRef.current;
    if (!canvas) return;
    const density = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(viewSize.width * density));
    const height = Math.max(1, Math.round(viewSize.height * density));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d") as CanvasLike | null;
    if (!ctx) return;
    ctx.clearRect?.(0, 0, width, height);
    const scale = { x: density, y: density };
    drawStrokes(ctx, history.strokes, scale);
    if (history.draft) drawStroke(ctx, history.draft, scale);
  }, [history, viewSize.width, viewSize.height]);

  const pointFrom = useCallback((event: { clientX: number; clientY: number }): AnnotatePoint => {
    const rect = inkRef.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled || activePointer.current !== null || event.button !== 0) return;
    event.preventDefault();
    activePointer.current = event.pointerId;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onStrokeStart(pointFrom(event));
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== event.pointerId) return;
    // Fast strokes deliver several samples per frame; keep them all.
    const native = event.nativeEvent;
    const coalesced =
      typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    const samples = coalesced.length > 0 ? coalesced : [native];
    onStrokeMove(samples.map(pointFrom));
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== event.pointerId) return;
    activePointer.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    onStrokeEnd();
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== event.pointerId) return;
    activePointer.current = null;
    onStrokeCancel();
  };

  // Capture lost without a pointerup (the window lost focus): keep what was drawn.
  const handleLostPointerCapture = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== event.pointerId) return;
    activePointer.current = null;
    onStrokeEnd();
  };

  return (
    <div dir="ltr" className="annotate-canvas">
      <canvas ref={imageRef} className="annotate-canvas" aria-hidden="true" />
      <canvas
        ref={inkRef}
        className="annotate-canvas annotate-ink"
        aria-hidden="true"
        data-disabled={disabled ? "true" : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handleLostPointerCapture}
      />
    </div>
  );
}
