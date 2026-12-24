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

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CropDragKind = "new" | "move" | "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

const MIN_SELECTION_NORM = 0.015;

export function hitTestSelectionRect(
  point: NormalizedPoint,
  rect: NormalizedRect | null,
  viewWidth: number,
  viewHeight: number,
  handleRadiusPx = 10
): CropDragKind {
  if (!rect || rect.width <= 0 || rect.height <= 0 || viewWidth <= 0 || viewHeight <= 0) {
    return "new";
  }
  const px = point.x * viewWidth;
  const py = point.y * viewHeight;
  const left = rect.x * viewWidth;
  const top = rect.y * viewHeight;
  const right = (rect.x + rect.width) * viewWidth;
  const bottom = (rect.y + rect.height) * viewHeight;

  const rx = Math.min(handleRadiusPx, Math.max(2, (right - left) / 3));
  const ry = Math.min(handleRadiusPx, Math.max(2, (bottom - top) / 3));
  const dLeft = Math.abs(px - left);
  const dRight = Math.abs(px - right);
  const dTop = Math.abs(py - top);
  const dBottom = Math.abs(py - bottom);

  const nearLeft = dLeft <= rx && dLeft <= dRight;
  const nearRight = dRight <= rx && dRight < dLeft;
  const nearTop = dTop <= ry && dTop <= dBottom;
  const nearBottom = dBottom <= ry && dBottom < dTop;
  const inX = px >= left - rx && px <= right + rx;
  const inY = py >= top - ry && py <= bottom + ry;

  if (nearLeft && nearTop) return "nw";
  if (nearRight && nearTop) return "ne";
  if (nearLeft && nearBottom) return "sw";
  if (nearRight && nearBottom) return "se";
  if (nearTop && inX) return "n";
  if (nearBottom && inX) return "s";
  if (nearLeft && inY) return "w";
  if (nearRight && inY) return "e";
  if (px > left && px < right && py > top && py < bottom) return "move";
  return "new";
}

export function applySelectionDrag(
  kind: CropDragKind,
  initialRect: NormalizedRect | null,
  start: NormalizedPoint,
  current: NormalizedPoint
): NormalizedRect | null {
  if (kind === "new" || !initialRect) {
    const x1 = clamp01(start.x);
    const y1 = clamp01(start.y);
    const x2 = clamp01(current.x);
    const y2 = clamp01(current.y);
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    if (width < 0.004 || height < 0.004) return null;
    return { x, y, width, height };
  }

  if (kind === "move") {
    const dx = current.x - start.x;
    const dy = current.y - start.y;
    const width = Math.min(1, initialRect.width);
    const height = Math.min(1, initialRect.height);
    return {
      x: Math.max(0, Math.min(1 - width, initialRect.x + dx)),
      y: Math.max(0, Math.min(1 - height, initialRect.y + dy)),
      width,
      height,
    };
  }

  let left = clamp01(initialRect.x);
  let top = clamp01(initialRect.y);
  let right = clamp01(initialRect.x + initialRect.width);
  let bottom = clamp01(initialRect.y + initialRect.height);

  if (kind.includes("w")) {
    const maxLeft = Math.max(0, right - MIN_SELECTION_NORM);
    left = Math.min(maxLeft, clamp01(current.x));
  }
  if (kind.includes("e")) {
    const minRight = Math.min(1, left + MIN_SELECTION_NORM);
    right = Math.max(minRight, clamp01(current.x));
  }
  if (kind.includes("n")) {
    const maxTop = Math.max(0, bottom - MIN_SELECTION_NORM);
    top = Math.min(maxTop, clamp01(current.y));
  }
  if (kind.includes("s")) {
    const minBottom = Math.min(1, top + MIN_SELECTION_NORM);
    bottom = Math.max(minBottom, clamp01(current.y));
  }

  return {
    x: left,
    y: top,
    width: Math.max(0.004, right - left),
    height: Math.max(0.004, bottom - top),
  };
}

export function strokeIntersectsRect(stroke: AnnotateStroke, rect: NormalizedRect): boolean {
  const bounds = strokeBoundsNormalized(stroke);
  if (!bounds) return false;
  const rx2 = rect.x + rect.width;
  const ry2 = rect.y + rect.height;
  return bounds.maxX >= rect.x && bounds.minX <= rx2 && bounds.maxY >= rect.y && bounds.minY <= ry2;
}

export const DEFAULT_STROKE_COLOR = "#FF3B30";

export const DEFAULT_STROKE_WIDTH_PX = 4;
const DEFAULT_CROP_PADDING_PX = 24;
const MIN_CROP_EDGE_PX = 240;
// Safely below main's 20 MB MAX_SUBMIT_PNG_BYTES cap so dense 4K/5K full-screen
// lossless exports downscale gracefully instead of failing submit.
const DEFAULT_MAX_EXPORT_PNG_BYTES = 19 * 1024 * 1024;
const EXPORT_DOWNSCALE_STEPS = [1, 0.75, 0.5, 0.35];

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
export function isClosedCircleLoop(points: NormalizedPoint[], aspectRatio = 1): boolean {
  if (points.length < 8) return false;
  const xScale = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let pathLength = 0;

  for (let i = 0; i < points.length; i++) {
    const px = points[i].x * xScale;
    const py = points[i].y;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (i > 0) {
      pathLength += Math.hypot(px - points[i - 1].x * xScale, py - points[i - 1].y);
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
  const gap = Math.hypot((last.x - first.x) * xScale, last.y - first.y);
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

export function normalizedRectToPixelRect(
  rect: NormalizedRect,
  imageWidth: number,
  imageHeight: number
): PixelRect {
  if (imageWidth <= 0 || imageHeight <= 0) {
    return { x: 0, y: 0, width: Math.max(0, imageWidth), height: Math.max(0, imageHeight) };
  }
  const x1 = clamp01(rect.x);
  const y1 = clamp01(rect.y);
  const x2 = clamp01(rect.x + rect.width);
  const y2 = clamp01(rect.y + rect.height);
  const left = Math.max(0, Math.min(imageWidth - 1, Math.floor(Math.min(x1, x2) * imageWidth)));
  const top = Math.max(0, Math.min(imageHeight - 1, Math.floor(Math.min(y1, y2) * imageHeight)));
  const right = Math.max(left + 1, Math.min(imageWidth, Math.ceil(Math.max(x1, x2) * imageWidth)));
  const bottom = Math.max(
    top + 1,
    Math.min(imageHeight, Math.ceil(Math.max(y1, y2) * imageHeight))
  );
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
}

export function drawCleanSelectionOnContext(
  ctx: CanvasRenderingContext2D,
  selectionRect: NormalizedRect | null,
  fullWidth: number,
  fullHeight: number,
  options: {
    fullScreenSelected?: boolean;
    showHandles?: boolean;
    dpr?: number;
    veilCanvas?: HTMLCanvasElement | null;
  } = {}
) {
  if (fullWidth <= 0 || fullHeight <= 0) return;

  if (options.fullScreenSelected) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, Math.max(0, fullWidth - 2), Math.max(0, fullHeight - 2));
    ctx.restore();
    return;
  }

  if (!selectionRect || selectionRect.width <= 0 || selectionRect.height <= 0) {
    ctx.save();
    ctx.fillStyle = "rgba(0, 0, 0, 0.22)";
    ctx.fillRect(0, 0, fullWidth, fullHeight);
    ctx.restore();
    return;
  }

  const x = selectionRect.x * fullWidth;
  const y = selectionRect.y * fullHeight;
  const w = Math.max(2, selectionRect.width * fullWidth);
  const h = Math.max(2, selectionRect.height * fullHeight);

  if (typeof document !== "undefined") {
    const veilDpr =
      typeof options.dpr === "number" && Number.isFinite(options.dpr) && options.dpr > 0
        ? options.dpr
        : 1;
    const veilWidth = Math.max(1, Math.round(fullWidth * veilDpr));
    const veilHeight = Math.max(1, Math.round(fullHeight * veilDpr));
    const veil = options.veilCanvas ?? document.createElement("canvas");
    if (veil.width !== veilWidth || veil.height !== veilHeight) {
      veil.width = veilWidth;
      veil.height = veilHeight;
    }
    const vctx = veil.getContext("2d");
    if (vctx) {
      vctx.setTransform(veilDpr, 0, 0, veilDpr, 0, 0);
      vctx.globalCompositeOperation = "source-over";
      vctx.clearRect(0, 0, fullWidth, fullHeight);
      vctx.fillStyle = "rgba(0, 0, 0, 0.36)";
      vctx.fillRect(0, 0, fullWidth, fullHeight);
      vctx.globalCompositeOperation = "destination-out";
      vctx.fillStyle = "#000";
      vctx.fillRect(x, y, w, h);
      ctx.drawImage(veil, 0, 0, fullWidth, fullHeight);
    }
  }

  // Crisp native-crop hairline guide (never baked into the exported PNG).
  ctx.save();
  ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
  ctx.lineWidth = 2.5;
  ctx.strokeRect(x, y, w, h);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.94)";
  ctx.lineWidth = 1.25;
  ctx.strokeRect(x, y, w, h);
  if (options.showHandles !== false && w >= 24 && h >= 24) {
    const handles: [number, number][] = [
      [x, y],
      [x + w / 2, y],
      [x + w, y],
      [x + w, y + h / 2],
      [x + w, y + h],
      [x + w / 2, y + h],
      [x, y + h],
      [x, y + h / 2],
    ];
    for (const [hx, hy] of handles) {
      ctx.beginPath();
      ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
      ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  ctx.restore();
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
    left = Math.round((left + right - minEdge) / 2);
    right = left + minEdge;
  }
  if (bottom - top < minEdge) {
    top = Math.round((top + bottom - minEdge) / 2);
    bottom = top + minEdge;
  }

  // Shift, don't clamp: a rect hanging off an edge keeps its size inside the image.
  const width = Math.min(imageWidth, right - left);
  const height = Math.min(imageHeight, bottom - top);
  return {
    x: Math.max(0, Math.min(left, imageWidth - width)),
    y: Math.max(0, Math.min(top, imageHeight - height)),
    width,
    height,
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
  options: {
    spotlight?: boolean;
    cropRect?: PixelRect;
    dpr?: number;
    veilCanvas?: HTMLCanvasElement | null;
  } = {}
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
      const veilDpr =
        typeof options.dpr === "number" && Number.isFinite(options.dpr) && options.dpr > 0
          ? options.dpr
          : 1;
      const veilWidth = Math.max(1, Math.round(crop.width * veilDpr));
      const veilHeight = Math.max(1, Math.round(crop.height * veilDpr));
      const veil = options.veilCanvas ?? document.createElement("canvas");
      if (veil.width !== veilWidth || veil.height !== veilHeight) {
        veil.width = veilWidth;
        veil.height = veilHeight;
      }
      const vctx = veil.getContext("2d");
      if (vctx) {
        vctx.setTransform(veilDpr, 0, 0, veilDpr, 0, 0);
        vctx.globalCompositeOperation = "source-over";
        vctx.clearRect(0, 0, crop.width, crop.height);
        vctx.fillStyle = "rgba(0, 0, 0, 0.28)";
        vctx.fillRect(0, 0, crop.width, crop.height);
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
    const minPoints = stroke.tool === "circle" ? 1 : 2;
    if (stroke.points.length < minPoints) continue;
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

function renderExportPngWithinBudget(
  img: HTMLImageElement,
  strokes: AnnotateStroke[],
  fullWidth: number,
  fullHeight: number,
  cropRect: PixelRect,
  maxBytes: number
): { pngBase64: string; width: number; height: number } {
  let best = { pngBase64: "", width: cropRect.width, height: cropRect.height };
  for (const scale of EXPORT_DOWNSCALE_STEPS) {
    const outWidth = Math.max(1, Math.round(cropRect.width * scale));
    const outHeight = Math.max(1, Math.round(cropRect.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = outWidth;
    canvas.height = outHeight;
    try {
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
        outWidth,
        outHeight
      );

      // Never bake the dark spotlight veil into the exported PNG so vision models
      // keep full legibility across surrounding UI labels.
      const scaledCrop: PixelRect = {
        x: cropRect.x * scale,
        y: cropRect.y * scale,
        width: outWidth,
        height: outHeight,
      };
      drawStrokesOnContext(ctx, strokes, fullWidth * scale, fullHeight * scale, {
        spotlight: false,
        cropRect: scaledCrop,
      });

      const exported = canvas.toDataURL("image/png");
      const commaIdx = exported.indexOf(",");
      const pngBase64 = commaIdx >= 0 ? exported.slice(commaIdx + 1) : exported;
      best = { pngBase64, width: outWidth, height: outHeight };
      const approxBytes = Math.floor((pngBase64.length * 3) / 4);
      if (approxBytes <= maxBytes) break;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  return best;
}

export async function flattenAnnotatedImage({
  dataUrl,
  strokes,
  cropMode,
  explicitCropRect = null,
  alsoExportFull = false,
  maxBytes = DEFAULT_MAX_EXPORT_PNG_BYTES,
}: {
  dataUrl: string;
  strokes: AnnotateStroke[];
  cropMode: AnnotateCropMode;
  explicitCropRect?: NormalizedRect | null;
  alsoExportFull?: boolean;
  maxBytes?: number;
}): Promise<{
  pngBase64: string;
  width: number;
  height: number;
  fullPngBase64?: string;
  fullWidth?: number;
  fullHeight?: number;
}> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed to decode captured screenshot"));
    el.src = dataUrl;
  });

  const fullWidth = img.naturalWidth || img.width;
  const fullHeight = img.naturalHeight || img.height;
  const fullRect: PixelRect = { x: 0, y: 0, width: fullWidth, height: fullHeight };
  const hasExplicitCrop =
    cropMode === "region" &&
    Boolean(explicitCropRect && explicitCropRect.width > 0 && explicitCropRect.height > 0);
  const isRegionCrop = hasExplicitCrop || (cropMode === "region" && strokes.length > 0);
  const cropRect = hasExplicitCrop
    ? normalizedRectToPixelRect(explicitCropRect!, fullWidth, fullHeight)
    : isRegionCrop
      ? computeCropRect(strokes, fullWidth, fullHeight)
      : fullRect;

  const primary = renderExportPngWithinBudget(
    img,
    strokes,
    fullWidth,
    fullHeight,
    cropRect,
    maxBytes
  );

  if (alsoExportFull && isRegionCrop) {
    const full = renderExportPngWithinBudget(
      img,
      strokes,
      fullWidth,
      fullHeight,
      fullRect,
      maxBytes
    );
    return {
      ...primary,
      fullPngBase64: full.pngBase64,
      fullWidth: full.width,
      fullHeight: full.height,
    };
  }

  return primary;
}
