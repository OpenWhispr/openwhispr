// Immutable drawing model for the Annotate overlay. Every function returns a
// new history and never mutates its input, so React state updates stay cheap
// and undo snapshots can share stroke objects safely.

import type { AnnotateColorId, AnnotateTool, AnnotateWidth } from "./annotatePalette.ts";

export interface AnnotatePoint {
  readonly x: number;
  readonly y: number;
}

export interface AnnotateStrokeStyle {
  readonly tool: AnnotateTool;
  readonly color: AnnotateColorId;
  readonly width: AnnotateWidth;
}

/**
 * Points are in overlay (CSS) pixels. A pen stroke keeps every sampled point;
 * a rectangle or arrow keeps only [start, end].
 */
export interface AnnotateStroke extends AnnotateStrokeStyle {
  readonly points: readonly AnnotatePoint[];
}

export type AnnotateStrokeList = readonly AnnotateStroke[];

export interface AnnotateHistory {
  readonly strokes: AnnotateStrokeList;
  /** The stroke under the pointer; not part of the drawing until committed. */
  readonly draft: AnnotateStroke | null;
  readonly past: readonly AnnotateStrokeList[];
  readonly future: readonly AnnotateStrokeList[];
}

/** Shapes smaller than this on either axis (rect) or in length (arrow) are dropped. */
export const MIN_SHAPE_EXTENT_PX = 2;
export const MIN_ARROW_LENGTH_PX = 4;
/** Oldest undo steps are forgotten beyond this depth. */
export const MAX_HISTORY_DEPTH = 200;

export function createAnnotateHistory(): AnnotateHistory {
  return { strokes: [], draft: null, past: [], future: [] };
}

function isFinitePoint(point: AnnotatePoint | null | undefined): point is AnnotatePoint {
  return Boolean(point) && Number.isFinite(point.x) && Number.isFinite(point.y);
}

function copyPoint(point: AnnotatePoint): AnnotatePoint {
  return { x: point.x, y: point.y };
}

/** Starts a new draft stroke. A draft already in progress is discarded. */
export function beginStroke(
  history: AnnotateHistory,
  style: AnnotateStrokeStyle,
  point: AnnotatePoint
): AnnotateHistory {
  if (!isFinitePoint(point)) return history;
  const draft: AnnotateStroke = {
    tool: style.tool,
    color: style.color,
    width: style.width,
    points: [copyPoint(point)],
  };
  return { ...history, draft };
}

export function extendStroke(history: AnnotateHistory, point: AnnotatePoint): AnnotateHistory {
  const { draft } = history;
  if (!draft || !isFinitePoint(point)) return history;
  if (draft.tool === "pen") {
    const last = draft.points[draft.points.length - 1];
    if (last && last.x === point.x && last.y === point.y) return history;
    return { ...history, draft: { ...draft, points: [...draft.points, copyPoint(point)] } };
  }
  return { ...history, draft: { ...draft, points: [draft.points[0], copyPoint(point)] } };
}

/** Whether a finished stroke would draw something visible. A pen tap is a dot. */
export function isDrawableStroke(stroke: AnnotateStroke): boolean {
  if (stroke.points.length === 0) return false;
  if (stroke.tool === "pen") return true;
  if (stroke.points.length < 2) return false;
  const [start, end] = stroke.points;
  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);
  if (stroke.tool === "rect") return dx >= MIN_SHAPE_EXTENT_PX && dy >= MIN_SHAPE_EXTENT_PX;
  return Math.hypot(dx, dy) >= MIN_ARROW_LENGTH_PX;
}

function pushPast(
  past: readonly AnnotateStrokeList[],
  strokes: AnnotateStrokeList
): readonly AnnotateStrokeList[] {
  const next = [...past, strokes];
  return next.length > MAX_HISTORY_DEPTH ? next.slice(next.length - MAX_HISTORY_DEPTH) : next;
}

/** Adds the draft to the drawing. A degenerate draft is dropped without a history step. */
export function commitStroke(history: AnnotateHistory): AnnotateHistory {
  const { draft } = history;
  if (!draft) return history;
  if (!isDrawableStroke(draft)) return { ...history, draft: null };
  return {
    strokes: [...history.strokes, draft],
    draft: null,
    past: pushPast(history.past, history.strokes),
    future: [],
  };
}

export function cancelStroke(history: AnnotateHistory): AnnotateHistory {
  return history.draft ? { ...history, draft: null } : history;
}

export function canUndo(history: AnnotateHistory): boolean {
  return history.past.length > 0;
}

export function canRedo(history: AnnotateHistory): boolean {
  return history.future.length > 0;
}

export function undo(history: AnnotateHistory): AnnotateHistory {
  if (!canUndo(history)) return history;
  const previous = history.past[history.past.length - 1];
  return {
    strokes: previous,
    draft: null,
    past: history.past.slice(0, -1),
    future: [...history.future, history.strokes],
  };
}

export function redo(history: AnnotateHistory): AnnotateHistory {
  if (!canRedo(history)) return history;
  const next = history.future[history.future.length - 1];
  return {
    strokes: next,
    draft: null,
    past: pushPast(history.past, history.strokes),
    future: history.future.slice(0, -1),
  };
}

/** Removes every stroke as one undoable step. Clearing an empty drawing is a no-op. */
export function clearStrokes(history: AnnotateHistory): AnnotateHistory {
  if (history.strokes.length === 0) return cancelStroke(history);
  return {
    strokes: [],
    draft: null,
    past: pushPast(history.past, history.strokes),
    future: [],
  };
}
