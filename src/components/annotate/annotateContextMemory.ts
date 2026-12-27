import type {
  AnnotateSourceContext,
  AnnotateStrokeSummary,
  AnnotateTarget,
} from "../../types/electron";
import { strokeBoundsNormalized, type AnnotateStroke } from "./annotateGeometry";

export type { AnnotateSourceContext };

const MAX_REMEMBERED_CONTEXTS = 50;

export function resolveSourceContextIdentity(
  sourceContext: AnnotateSourceContext | null | undefined
): { key: string; label: string } | null {
  if (!sourceContext) return null;
  const bundle = sourceContext.bundleId?.trim().toLowerCase();
  const appName = sourceContext.appName?.trim();
  const contextKey = sourceContext.contextKey?.trim();
  if (contextKey) {
    return { key: `context:${contextKey}`, label: appName || bundle || "" };
  }
  if (bundle) {
    return { key: `bundle:${bundle}`, label: appName || bundle };
  }
  if (appName) {
    return { key: `app:${appName.toLowerCase()}`, label: appName };
  }
  return null;
}

export function resolveInitialAnnotateTarget({
  targets,
  sourceContext,
  defaultTarget,
  lastTargetId,
  targetByContext,
}: {
  targets: AnnotateTarget[];
  sourceContext?: AnnotateSourceContext | null;
  defaultTarget: string;
  lastTargetId: string;
  targetByContext?: Record<string, string>;
}): { targetId: string; suggestedLabel: string | null } {
  const byId = (id: string) => targets.find((t) => t.id === id);

  if (defaultTarget && defaultTarget !== "lastUsed") {
    const pinned = byId(defaultTarget);
    if (pinned) {
      if (defaultTarget === "claude" && !pinned.running) {
        const cli = byId("claude-code");
        if (cli?.running) return { targetId: cli.id, suggestedLabel: null };
      }
      return { targetId: pinned.id, suggestedLabel: null };
    }
  }

  const identity = resolveSourceContextIdentity(sourceContext);
  if (identity && targetByContext?.[identity.key]) {
    const remembered = byId(targetByContext[identity.key]);
    if (remembered && remembered.running) {
      return { targetId: remembered.id, suggestedLabel: identity.label || null };
    }
  }

  if (lastTargetId) {
    const last = byId(lastTargetId);
    if (last && last.running) {
      return { targetId: last.id, suggestedLabel: null };
    }
  }

  if (byId("previous")) {
    return { targetId: "previous", suggestedLabel: null };
  }
  const firstRunning = targets.find((t) => t.running && t.id !== "clipboard");
  return {
    targetId: firstRunning?.id ?? targets[0]?.id ?? "clipboard",
    suggestedLabel: null,
  };
}

const FORBIDDEN_CONTEXT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function parseAnnotateTargetByContext(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid = Object.entries(parsed).filter(
      ([k, v]) =>
        k.length > 0 && !FORBIDDEN_CONTEXT_KEYS.has(k) && typeof v === "string" && v.length > 0
    );
    const trimmed = valid.slice(Math.max(0, valid.length - MAX_REMEMBERED_CONTEXTS));
    const clean: Record<string, string> = {};
    for (const [k, v] of trimmed) {
      clean[k] = v as string;
    }
    return clean;
  } catch {
    return {};
  }
}

export function recordContextTarget(
  existing: Record<string, string> | undefined,
  contextKey: string,
  targetId: string,
  maxEntries = MAX_REMEMBERED_CONTEXTS
): Record<string, string> {
  const next: Record<string, string> = {};
  const entries = Object.entries(existing || {}).filter(([k]) => k !== contextKey);
  const trimmed = entries.slice(Math.max(0, entries.length - (maxEntries - 1)));
  for (const [k, v] of trimmed) {
    next[k] = v;
  }
  next[contextKey] = targetId;
  return next;
}

export function summarizeStrokeAnnotations(strokes: AnnotateStroke[]): AnnotateStrokeSummary[] {
  const summaries: AnnotateStrokeSummary[] = [];
  for (const stroke of strokes) {
    const bounds = strokeBoundsNormalized(stroke);
    if (!bounds) continue;
    summaries.push({
      tool: stroke.tool,
      color: stroke.color,
      bounds: {
        x: Number(bounds.minX.toFixed(4)),
        y: Number(bounds.minY.toFixed(4)),
        width: Number((bounds.maxX - bounds.minX).toFixed(4)),
        height: Number((bounds.maxY - bounds.minY).toFixed(4)),
      },
    });
  }
  return summaries;
}

export const VISIBLE_TARGET_COUNT = 5;

export function orderAnnotateTargets<T extends { running: boolean }>(targets: T[]): T[] {
  return [...targets.filter((t) => t.running), ...targets.filter((t) => !t.running)];
}

// Running targets lead; the selected one always stays in the strip, taking the last
// slot when it would otherwise sit behind More.
export function splitAnnotateTargets<T extends { id: string; running: boolean }>(
  targets: T[],
  selectedId: string,
  visibleCount = VISIBLE_TARGET_COUNT
): { visible: T[]; overflow: T[] } {
  const ordered = orderAnnotateTargets(targets);
  const visible = ordered.slice(0, visibleCount);
  const overflow = ordered.slice(visibleCount);
  const hidden = overflow.findIndex((t) => t.id === selectedId);
  if (hidden >= 0 && visible.length > 0) {
    const [selected] = overflow.splice(hidden, 1, visible[visible.length - 1]);
    visible[visible.length - 1] = selected;
  }
  return { visible, overflow };
}
