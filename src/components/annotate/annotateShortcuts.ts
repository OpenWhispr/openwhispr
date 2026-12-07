// Keyboard shortcuts inside the Annotate overlay. Pure: the overlay passes a
// keydown event and the platform, and acts on the returned action.

import type { Platform } from "../../utils/platform.ts";
import { ANNOTATE_COLORS, type AnnotateColorId, type AnnotateTool } from "./annotatePalette.ts";

export type AnnotateShortcutAction =
  | { type: "tool"; tool: AnnotateTool }
  | { type: "color"; color: AnnotateColorId }
  | { type: "cycleWidth" }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "clear" }
  | { type: "cancel" }
  | { type: "done" };

/** The KeyboardEvent fields the resolver reads. */
export interface AnnotateKeyEvent {
  readonly key: string;
  readonly code?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
}

const TOOL_KEYS: Readonly<Record<string, AnnotateTool>> = { p: "pen", r: "rect", a: "arrow" };

// Keys 1-6, from either the main row (by physical key, so layouts where the
// digits need Shift still work) or the number pad.
function colorIndexFor(event: AnnotateKeyEvent): number {
  const digit = /^(?:Digit|Numpad)([1-6])$/.exec(event.code ?? "")?.[1] ?? event.key;
  const index = Number(digit) - 1;
  return /^[1-6]$/.test(digit) ? index : -1;
}

/**
 * The overlay action for a keydown, or null when the key is not a shortcut,
 * an IME is composing, or another handler already took the event.
 */
export function resolveAnnotateShortcut(
  event: AnnotateKeyEvent,
  platform: Platform
): AnnotateShortcutAction | null {
  if (event.isComposing || event.defaultPrevented) return null;

  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const mod = platform === "darwin" ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
  // The other platform's modifier (Ctrl on macOS, Win/Super elsewhere) is never ours.
  const otherMod = platform === "darwin" ? Boolean(event.ctrlKey) : Boolean(event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);

  if (mod) {
    if (otherMod || alt) return null;
    if (key === "z") return shift ? { type: "redo" } : { type: "undo" };
    if (key === "y" && !shift && platform !== "darwin") return { type: "redo" };
    return null;
  }
  if (otherMod || alt) return null;

  if (key === "Escape") return { type: "cancel" };
  // Holding Enter or Delete must not fire twice.
  if (event.repeat) return null;
  if (key === "Enter") return { type: "done" };
  if (key === "Delete") return { type: "clear" };

  const tool = TOOL_KEYS[key];
  if (tool) return { type: "tool", tool };
  if (key === "w") return { type: "cycleWidth" };

  const colorIndex = colorIndexFor(event);
  if (colorIndex >= 0) return { type: "color", color: ANNOTATE_COLORS[colorIndex].id };

  return null;
}
