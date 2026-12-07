// Geometry and flattening for the Annotate overlay. Strokes are recorded in
// overlay (CSS) pixels; the screenshot is in device pixels, and the output PNG
// may be scaled down from that. Everything here is pure or draws through the
// small CanvasLike surface, so it runs in node tests without a real canvas.

import { ANNOTATE_MAX_OUTPUT_EDGE_PX } from "../../utils/annotateSettings.ts";
import { annotateColorHex, annotateWidthPx } from "./annotatePalette.ts";
import type { AnnotatePoint, AnnotateStroke, AnnotateStrokeList } from "./annotateModel.ts";

export interface AnnotateSize {
  readonly width: number;
  readonly height: number;
}

export interface AnnotateRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Output pixels per overlay pixel on each axis. */
export interface AnnotateScale {
  readonly x: number;
  readonly y: number;
}

/** The subset of CanvasRenderingContext2D that drawing and flattening use. */
export interface CanvasLike {
  strokeStyle: unknown;
  fillStyle: unknown;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  closePath(): void;
  stroke(): void;
  fill(): void;
  strokeRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void;
  clearRect?(x: number, y: number, width: number, height: number): void;
  save?(): void;
  restore?(): void;
}

/** A rectangle with a positive width and height, whatever direction it was dragged in. */
export function normalizeRect(start: AnnotatePoint, end: AnnotatePoint): AnnotateRect {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

/** Half-angle between the shaft and each barb of the arrow head. */
export const ARROW_HEAD_ANGLE = Math.PI / 6;

/** Arrow head length for a stroke width, both in the same pixel space. */
export function arrowHeadLength(lineWidth: number): number {
  return Math.max(12, lineWidth * 3.5);
}

/**
 * The two barb ends of an arrow head at `end`, mirror images across the shaft.
 * The head never grows longer than half the shaft, so short arrows stay arrows.
 */
export function arrowHeadPoints(
  start: AnnotatePoint,
  end: AnnotatePoint,
  headLength: number
): [AnnotatePoint, AnnotatePoint] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const size = Math.min(headLength, length / 2);
  const angle = Math.atan2(dy, dx);
  const barb = (offset: number): AnnotatePoint => ({
    x: end.x - size * Math.cos(angle + offset),
    y: end.y - size * Math.sin(angle + offset),
  });
  return [barb(ARROW_HEAD_ANGLE), barb(-ARROW_HEAD_ANGLE)];
}

/**
 * The PNG size for a screenshot: the long edge is capped at `maxEdge`, the
 * aspect ratio is kept, and the image is never scaled up. A maxEdge of 0 (or
 * less) keeps the full size.
 */
export function computeOutputSize(
  imagePx: AnnotateSize,
  maxEdge: number = ANNOTATE_MAX_OUTPUT_EDGE_PX
): AnnotateSize {
  const width = Math.max(1, Math.round(imagePx.width));
  const height = Math.max(1, Math.round(imagePx.height));
  const longEdge = Math.max(width, height);
  if (!(maxEdge > 0) || longEdge <= maxEdge) return { width, height };
  const ratio = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/** Output pixels per overlay pixel, from the overlay's CSS size and the output size. */
export function computeImageScale(viewSize: AnnotateSize, outputSize: AnnotateSize): AnnotateScale {
  return {
    x: viewSize.width > 0 ? outputSize.width / viewSize.width : 1,
    y: viewSize.height > 0 ? outputSize.height / viewSize.height : 1,
  };
}

export function toImageSpace(point: AnnotatePoint, scale: AnnotateScale): AnnotatePoint {
  return { x: point.x * scale.x, y: point.y * scale.y };
}

/** Stroke widths scale with the smaller axis, so a line never looks bolder than drawn. */
export function lineScale(scale: AnnotateScale): number {
  return Math.min(scale.x, scale.y);
}

/** Draws one stroke. A scale of {1, 1} draws in overlay pixels (the live canvas). */
export function drawStroke(
  ctx: CanvasLike,
  stroke: AnnotateStroke,
  scale: AnnotateScale = { x: 1, y: 1 }
): void {
  const points = stroke.points.map((point) => toImageSpace(point, scale));
  if (points.length === 0) return;
  const color = annotateColorHex(stroke.color);
  const lineWidth = annotateWidthPx(stroke.width) * lineScale(scale);

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (stroke.tool === "pen") {
    if (points.length === 1) {
      ctx.beginPath();
      ctx.arc(points[0].x, points[0].y, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.stroke();
    return;
  }

  if (points.length < 2) return;
  const [start, end] = points;

  if (stroke.tool === "rect") {
    const rect = normalizeRect(start, end);
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
    return;
  }

  const [left, right] = arrowHeadPoints(start, end, arrowHeadLength(lineWidth));
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.lineTo(end.x, end.y);
  ctx.moveTo(left.x, left.y);
  ctx.lineTo(end.x, end.y);
  ctx.lineTo(right.x, right.y);
  ctx.stroke();
}

export function drawStrokes(
  ctx: CanvasLike,
  strokes: AnnotateStrokeList,
  scale?: AnnotateScale
): void {
  for (const stroke of strokes) drawStroke(ctx, stroke, scale);
}

export interface FlattenAnnotationOptions {
  /** The decoded screenshot (an ImageBitmap in the overlay). */
  readonly image: unknown;
  readonly strokes: AnnotateStrokeList;
  /** The overlay's CSS size, the space the strokes were recorded in. */
  readonly viewSize: AnnotateSize;
  /** The canvas size, from computeOutputSize. */
  readonly outputSize: AnnotateSize;
}

/** Draws the screenshot, then every stroke in order, onto an output-sized canvas. */
export function flattenAnnotation(ctx: CanvasLike, options: FlattenAnnotationOptions): void {
  const { image, strokes, viewSize, outputSize } = options;
  ctx.drawImage(image, 0, 0, outputSize.width, outputSize.height);
  drawStrokes(ctx, strokes, computeImageScale(viewSize, outputSize));
}
