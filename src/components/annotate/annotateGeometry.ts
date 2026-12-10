export type AnnotateTool = "circle" | "box" | "arrow";
export type AnnotateCropMode = "full" | "region";

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface AnnotateStroke {
  id: string;
  tool: AnnotateTool;
  color: string;
  /** Stroke width relative to a 1440px-wide viewport so Retina output matches preview weight. */
  widthPx: number;
  points: NormalizedPoint[];
  isClosedLoop?: boolean;
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const ANNOTATE_COLORS = [
  { id: "coral", label: "Red", value: "#FF3B30" },
  { id: "blue", label: "Blue", value: "#0A84FF" },
  { id: "amber", label: "Amber", value: "#FF9F0A" },
  { id: "emerald", label: "Green", value: "#30D158" },
] as const;

export const DEFAULT_STROKE_WIDTH_PX = 4;
const DEFAULT_CROP_PADDING_PX = 160;
const MIN_CROP_EDGE_PX = 240;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function strokeBoundsNormalized(
  stroke: AnnotateStroke
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (!stroke.points.length) return null;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const pt of stroke.points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Detect a Clicky-style circle / lasso loop: enough path length and bounding
 * area, ending reasonably close to where it started.
 */
export function isClosedCircleLoop(points: NormalizedPoint[]): boolean {
  if (points.length < 8) return false;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let pathLength = 0;

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
    if (i > 0) {
      pathLength += Math.hypot(pt.x - points[i - 1].x, pt.y - points[i - 1].y);
    }
  }

  const width = maxX - minX;
  const height = maxY - minY;
  const diagonal = Math.hypot(width, height);
  if (diagonal < 0.025 || width < 0.01 || height < 0.01 || pathLength < diagonal * 2.1) {
    return false;
  }

  const first = points[0];
  const last = points[points.length - 1];
  const gap = Math.hypot(last.x - first.x, last.y - first.y);
  return gap <= diagonal * 0.48;
}

export function computeUnionBoundsNormalized(
  strokes: AnnotateStroke[]
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let found = false;

  for (const stroke of strokes) {
    const bounds = strokeBoundsNormalized(stroke);
    if (!bounds) continue;
    found = true;
    if (bounds.minX < minX) minX = bounds.minX;
    if (bounds.minY < minY) minY = bounds.minY;
    if (bounds.maxX > maxX) maxX = bounds.maxX;
    if (bounds.maxY > maxY) maxY = bounds.maxY;
  }

  return found ? { minX, minY, maxX, maxY } : null;
}

export function computeCropRect(
  strokes: AnnotateStroke[],
  imageWidth: number,
  imageHeight: number,
  paddingPx?: number
): PixelRect {
  const full: PixelRect = { x: 0, y: 0, width: imageWidth, height: imageHeight };
  const union = computeUnionBoundsNormalized(strokes);
  if (!union || imageWidth <= 0 || imageHeight <= 0) return full;

  const scale = Math.max(1, imageWidth / 1440);
  const effectivePadding =
    paddingPx !== undefined ? paddingPx : Math.round(DEFAULT_CROP_PADDING_PX * scale);
  const minEdge = paddingPx !== undefined ? MIN_CROP_EDGE_PX : Math.round(MIN_CROP_EDGE_PX * scale);

  let left = Math.floor(union.minX * imageWidth) - effectivePadding;
  let top = Math.floor(union.minY * imageHeight) - effectivePadding;
  let right = Math.ceil(union.maxX * imageWidth) + effectivePadding;
  let bottom = Math.ceil(union.maxY * imageHeight) + effectivePadding;

  if (right - left < minEdge) {
    const center = (left + right) / 2;
    left = Math.floor(center - minEdge / 2);
    right = Math.ceil(center + minEdge / 2);
  }
  if (bottom - top < minEdge) {
    const center = (top + bottom) / 2;
    top = Math.floor(center - minEdge / 2);
    bottom = Math.ceil(center + minEdge / 2);
  }

  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(imageWidth, right);
  bottom = Math.min(imageHeight, bottom);

  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

function drawFreehandPath(
  ctx: CanvasRenderingContext2D,
  points: NormalizedPoint[],
  mapX: (nx: number) => number,
  mapY: (ny: number) => number
) {
  if (points.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(mapX(points[0].x), mapY(points[0].y));
  if (points.length === 1) {
    ctx.lineTo(mapX(points[0].x) + 0.1, mapY(points[0].y) + 0.1);
    return;
  }
  for (let i = 1; i < points.length - 1; i++) {
    const currX = mapX(points[i].x);
    const currY = mapY(points[i].y);
    const nextX = mapX(points[i + 1].x);
    const nextY = mapY(points[i + 1].y);
    ctx.quadraticCurveTo(currX, currY, (currX + nextX) / 2, (currY + nextY) / 2);
  }
  const last = points[points.length - 1];
  ctx.lineTo(mapX(last.x), mapY(last.y));
}

function drawBoxPath(
  ctx: CanvasRenderingContext2D,
  points: NormalizedPoint[],
  mapX: (nx: number) => number,
  mapY: (ny: number) => number,
  widthScale = 1
) {
  if (points.length < 2) return;
  const start = points[0];
  const end = points[points.length - 1];
  const x = Math.min(mapX(start.x), mapX(end.x));
  const y = Math.min(mapY(start.y), mapY(end.y));
  const w = Math.abs(mapX(end.x) - mapX(start.x));
  const h = Math.abs(mapY(end.y) - mapY(start.y));
  const radius = Math.min(10 * widthScale, w / 4, h / 4);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
}

function drawArrowPath(
  ctx: CanvasRenderingContext2D,
  points: NormalizedPoint[],
  mapX: (nx: number) => number,
  mapY: (ny: number) => number,
  lineWidth: number
) {
  if (points.length < 2) return;
  const x1 = mapX(points[0].x);
  const y1 = mapY(points[0].y);
  const last = points[points.length - 1];
  const x2 = mapX(last.x);
  const y2 = mapY(last.y);
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const headLen = Math.max(14, lineWidth * 4.2);

  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - headLen * Math.cos(angle - Math.PI / 6),
    y2 - headLen * Math.sin(angle - Math.PI / 6)
  );
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - headLen * Math.cos(angle + Math.PI / 6),
    y2 - headLen * Math.sin(angle + Math.PI / 6)
  );
}

export function drawStrokesOnContext(
  ctx: CanvasRenderingContext2D,
  strokes: AnnotateStroke[],
  fullWidth: number,
  fullHeight: number,
  options: { spotlight?: boolean; cropRect?: PixelRect } = {}
) {
  if (strokes.length === 0) return;

  const crop = options.cropRect ?? { x: 0, y: 0, width: fullWidth, height: fullHeight };
  const mapX = (nx: number) => nx * fullWidth - crop.x;
  const mapY = (ny: number) => ny * fullHeight - crop.y;
  const widthScale = Math.max(0.75, fullWidth / 1440);

  // Clicky-style subtle spotlight veil on the live overlay only: uses
  // destination-out on an offscreen layer so overlapping circles/boxes union
  // cleanly instead of inverting back to dark.
  if (options.spotlight && typeof document !== "undefined") {
    const spotlightRegions = strokes.filter(
      (s) => (s.tool === "box" && s.points.length >= 2) || (s.tool === "circle" && s.isClosedLoop)
    );
    if (spotlightRegions.length > 0) {
      const veil = document.createElement("canvas");
      veil.width = Math.max(1, Math.round(crop.width));
      veil.height = Math.max(1, Math.round(crop.height));
      const vctx = veil.getContext("2d");
      if (vctx) {
        vctx.fillStyle = "rgba(0, 0, 0, 0.28)";
        vctx.fillRect(0, 0, veil.width, veil.height);
        vctx.globalCompositeOperation = "destination-out";
        vctx.fillStyle = "#000";
        for (const stroke of spotlightRegions) {
          const bounds = strokeBoundsNormalized(stroke);
          if (!bounds) continue;
          const x = mapX(bounds.minX);
          const y = mapY(bounds.minY);
          const w = Math.max(2, mapX(bounds.maxX) - x);
          const h = Math.max(2, mapY(bounds.maxY) - y);
          vctx.beginPath();
          if (stroke.tool === "box") {
            vctx.roundRect(x, y, w, h, Math.min(10 * widthScale, w / 4, h / 4));
          } else {
            vctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
          }
          vctx.fill();
        }
        ctx.drawImage(veil, 0, 0, crop.width, crop.height);
      }
    }
  }

  for (const stroke of strokes) {
    const lineWidth = stroke.widthPx * widthScale;

    // Soft white outer halo ensures high contrast on both dark IDEs and light pages.
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineWidth = lineWidth + 3 * widthScale;
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 6 * widthScale;
    if (stroke.tool === "box") drawBoxPath(ctx, stroke.points, mapX, mapY, widthScale);
    else if (stroke.tool === "arrow") drawArrowPath(ctx, stroke.points, mapX, mapY, lineWidth);
    else drawFreehandPath(ctx, stroke.points, mapX, mapY);
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
    ctx.restore();
  }
}

export async function flattenAnnotatedImage({
  dataUrl,
  strokes,
  cropMode,
}: {
  dataUrl: string;
  strokes: AnnotateStroke[];
  cropMode: AnnotateCropMode;
}): Promise<{ pngBase64: string; width: number; height: number }> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed to decode captured screenshot"));
    el.src = dataUrl;
  });

  const fullWidth = img.naturalWidth || img.width;
  const fullHeight = img.naturalHeight || img.height;
  const cropRect =
    cropMode === "region" && strokes.length > 0
      ? computeCropRect(strokes, fullWidth, fullHeight)
      : { x: 0, y: 0, width: fullWidth, height: fullHeight };

  const canvas = document.createElement("canvas");
  canvas.width = cropRect.width;
  canvas.height = cropRect.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");

  ctx.drawImage(
    img,
    cropRect.x,
    cropRect.y,
    cropRect.width,
    cropRect.height,
    0,
    0,
    cropRect.width,
    cropRect.height
  );

  // Never bake the dark spotlight veil into the exported PNG so vision models
  // keep full legibility across surrounding UI labels.
  drawStrokesOnContext(ctx, strokes, fullWidth, fullHeight, {
    spotlight: false,
    cropRect,
  });

  const exported = canvas.toDataURL("image/png");
  const commaIdx = exported.indexOf(",");
  return {
    pngBase64: commaIdx >= 0 ? exported.slice(commaIdx + 1) : exported,
    width: cropRect.width,
    height: cropRect.height,
  };
}
