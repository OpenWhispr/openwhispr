import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Circle,
  Code2,
  Copy,
  Globe,
  Maximize,
  MessageSquareText,
  Mic,
  MicOff,
  Minimize,
  Monitor,
  Send,
  Square,
  Terminal,
  Trash2,
  Undo2,
  X,
} from "../icons";
import { cn } from "../lib/utils";
import { mirrorActiveAccountScope } from "../../lib/accountScopeMirror";
import { useSettingsStore } from "../../stores/settingsStore";
import { getCachedPlatform } from "../../utils/platform";
import type { AnnotateOpenPayload, AnnotateTarget } from "../../types/electron";
import {
  ANNOTATE_COLORS,
  DEFAULT_STROKE_WIDTH_PX,
  clamp01,
  drawStrokesOnContext,
  flattenAnnotatedImage,
  isClosedCircleLoop,
  type AnnotateCropMode,
  type AnnotateStroke,
  type AnnotateTool,
} from "./annotateGeometry";
import {
  resolveInitialAnnotateTarget,
  resolveSourceContextIdentity,
  summarizeStrokeAnnotations,
} from "./annotateContextMemory";
import { useAnnotateVoice } from "./useAnnotateVoice";

const WAVEFORM_BARS = 7;

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function targetIcon(target: AnnotateTarget) {
  if (target.variant === "cli") return Terminal;
  if (target.variant === "ide") return Code2;
  if (target.variant === "web") return Globe;
  if (target.variant === "clipboard") return Copy;
  return Monitor;
}

function LiveWaveform({ active, readLevel }: { active: boolean; readLevel: () => number }) {
  const barsRef = useRef<(HTMLSpanElement | null)[]>([]);

  useEffect(() => {
    if (!active) {
      for (const bar of barsRef.current) {
        if (bar) bar.style.transform = "scaleY(0.25)";
      }
      return;
    }

    let rafId = 0;
    const weights = [0.45, 0.72, 0.95, 1, 0.9, 0.68, 0.42];
    const tick = () => {
      const level = Math.min(1, readLevel() * 3.8);
      const t = performance.now() / 140;
      for (let i = 0; i < WAVEFORM_BARS; i++) {
        const el = barsRef.current[i];
        if (!el) continue;
        const pulse = 0.18 + level * weights[i] * (0.7 + 0.3 * Math.sin(t + i * 0.9));
        el.style.transform = `scaleY(${Math.max(0.2, Math.min(1, pulse))})`;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [active, readLevel]);

  return (
    <div className="flex items-center gap-[2px] h-4" aria-hidden="true">
      {Array.from({ length: WAVEFORM_BARS }).map((_, idx) => (
        <span
          key={idx}
          ref={(el) => {
            barsRef.current[idx] = el;
          }}
          className={cn(
            "w-[2.5px] h-4 rounded-full origin-center transition-colors",
            active ? "bg-red-400" : "bg-white/30"
          )}
          style={{ transform: "scaleY(0.25)" }}
        />
      ))}
    </div>
  );
}

/**
 * Full-screen Clicky-style screen annotation + simultaneous voice dictation
 * overlay (`?annotate=true`). Circle anything on screen while speaking, pick
 * a coding agent target, and press Enter (or the hotkey again) to send.
 */
export default function AnnotateOverlay() {
  const { t } = useTranslation();
  const voice = useAnnotateVoice();
  const spotlight = useSettingsStore((s) => s.annotateSpotlight);

  const [session, setSession] = useState<AnnotateOpenPayload | null>(null);
  const [strokes, setStrokes] = useState<AnnotateStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<AnnotateStroke | null>(null);
  const [tool, setTool] = useState<AnnotateTool>("circle");
  const [color, setColor] = useState<string>(ANNOTATE_COLORS[0].value);
  const [cropMode, setCropMode] = useState<AnnotateCropMode>(
    () => useSettingsStore.getState().annotateCropMode
  );
  const [selectedTargetId, setSelectedTargetId] = useState<string>("previous");
  const [suggestedContextLabel, setSuggestedContextLabel] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [typedNote, setTypedNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [dockAtTop, setDockAtTop] = useState(false);
  const [viewportTick, setViewportTick] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStrokeRef = useRef<AnnotateStroke | null>(null);
  const submittingRef = useRef(false);
  const submitGenRef = useRef(0);
  const sessionRef = useRef<AnnotateOpenPayload | null>(null);
  sessionRef.current = session;
  const strokesRef = useRef<AnnotateStroke[]>([]);
  strokesRef.current = strokes;
  const targetIdRef = useRef(selectedTargetId);
  targetIdRef.current = selectedTargetId;
  const cropModeRef = useRef(cropMode);
  cropModeRef.current = cropMode;
  const typedNoteRef = useRef(typedNote);
  typedNoteRef.current = typedNote;
  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  const isMac = getCachedPlatform() === "darwin";

  useEffect(() => mirrorActiveAccountScope(), []);

  useEffect(() => {
    const onResize = () => setViewportTick((v) => v + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const selectTarget = useCallback((id: string) => {
    setSelectedTargetId(id);
    setSuggestedContextLabel(null);
  }, []);

  const resetSessionState = useCallback(() => {
    activeStrokeRef.current = null;
    submittingRef.current = false;
    setActiveStroke(null);
    setStrokes([]);
    setTool("circle");
    setTypedNote("");
    setNoteOpen(false);
    setSubmitting(false);
    setSubmitError(null);
    setDockAtTop(false);
    setSuggestedContextLabel(null);
    voiceRef.current.clearError();
  }, []);

  // Always cancellable — even mid-transcription or before session arrives —
  // so a full-screen `screen-saver` overlay can never trap the user.
  const handleCancel = useCallback(() => {
    submitGenRef.current += 1;
    voiceRef.current.cancel();
    resetSessionState();
    setSession(null);
    void window.electronAPI?.annotateWindowCancel?.();
  }, [resetSessionState]);

  const handleSubmit = useCallback(async () => {
    const currentSession = sessionRef.current;
    if (!currentSession || submittingRef.current) return;
    submittingRef.current = true;
    const myGen = ++submitGenRef.current;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const pending = activeStrokeRef.current;
      const finalStrokes =
        pending && pending.points.length >= 2
          ? [...strokesRef.current, pending]
          : strokesRef.current;
      activeStrokeRef.current = null;
      setActiveStroke(null);
      if (pending && pending.points.length >= 2) {
        setStrokes(finalStrokes);
      }

      const [voiceResult, flattened] = await Promise.all([
        voiceRef.current.stopAndCollect(),
        flattenAnnotatedImage({
          dataUrl: currentSession.screenshot.dataUrl,
          strokes: finalStrokes,
          cropMode: cropModeRef.current,
        }),
      ]);

      if (submitGenRef.current !== myGen) return;

      // If voice transcription failed with an actual error (not silence/mute)
      // and the user hasn't typed a fallback note, keep the overlay open so
      // they see the error and can retry or type instead of sending a blank prompt.
      const extraNote = typedNoteRef.current.trim();
      if (voiceResult.error && !extraNote) {
        submittingRef.current = false;
        setSubmitting(false);
        setSubmitError(voiceResult.error);
        setNoteOpen(true);
        return;
      }

      const combinedTranscript = [voiceResult.text, extraNote].filter(Boolean).join("\n\n");
      const targetId = targetIdRef.current;
      const settings = useSettingsStore.getState();

      if (targetId && targetId !== "previous" && targetId !== "clipboard") {
        settings.setAnnotateLastTargetId(targetId);
      }
      if (targetId && targetId !== "clipboard") {
        const identity = resolveSourceContextIdentity(currentSession.sourceContext);
        if (identity) {
          settings.rememberAnnotateTargetForContext(identity.key, targetId);
        }
      }

      await window.electronAPI?.annotateWindowSubmit?.({
        sessionId: currentSession.sessionId,
        pngBase64: flattened.pngBase64,
        width: flattened.width,
        height: flattened.height,
        annotations: summarizeStrokeAnnotations(finalStrokes),
        transcript: combinedTranscript,
        targetId,
        autoSubmit: settings.annotateAutoSubmit,
        saveCapture: settings.annotateSaveCaptures,
        retentionDays: settings.annotateCaptureRetentionDays,
      });

      if (submitGenRef.current !== myGen) return;
      resetSessionState();
      setSession(null);
    } catch (error) {
      if (submitGenRef.current !== myGen) return;
      submittingRef.current = false;
      setSubmitting(false);
      setSubmitError(error instanceof Error ? error.message : "Failed to send capture");
    }
  }, [resetSessionState]);

  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;
  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;

  // Wire main-process lifecycle events and signal readiness.
  useEffect(() => {
    const unsubOpen = window.electronAPI?.onAnnotateWindowOpen?.((payload) => {
      submitGenRef.current += 1;
      voiceRef.current.cancel();
      resetSessionState();
      setSession(payload);
      const settings = useSettingsStore.getState();
      setCropMode(settings.annotateCropMode);
      const initial = resolveInitialAnnotateTarget({
        targets: payload.targets,
        sourceContext: payload.sourceContext,
        defaultTarget: settings.annotateDefaultTarget,
        lastTargetId: settings.annotateLastTargetId,
        targetByContext: settings.annotateTargetByContext,
      });
      setSelectedTargetId(initial.targetId);
      setSuggestedContextLabel(initial.suggestedLabel);
      if (voiceRef.current.streamingOnlyProvider) {
        setNoteOpen(true);
      } else {
        void voiceRef.current.start();
      }
    });

    const unsubConfirm = window.electronAPI?.onAnnotateWindowConfirm?.(() => {
      void handleSubmitRef.current();
    });

    const unsubDismiss = window.electronAPI?.onAnnotateWindowDismiss?.(() => {
      handleCancelRef.current();
    });

    window.electronAPI?.annotateWindowReady?.();
    return () => {
      unsubOpen?.();
      unsubConfirm?.();
      unsubDismiss?.();
    };
  }, [resetSessionState]);

  // Re-render vector annotations on the full-viewport canvas.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !session) return;
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = window.innerWidth;
    const cssHeight = window.innerHeight;
    if (
      canvas.width !== Math.round(cssWidth * dpr) ||
      canvas.height !== Math.round(cssHeight * dpr)
    ) {
      canvas.width = Math.round(cssWidth * dpr);
      canvas.height = Math.round(cssHeight * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const allStrokes = activeStroke ? [...strokes, activeStroke] : strokes;
    drawStrokesOnContext(ctx, allStrokes, cssWidth, cssHeight, { spotlight });
  }, [activeStroke, session, spotlight, strokes, viewportTick]);

  // Global overlay keyboard shortcuts — Escape is ALWAYS active (even while
  // loading or transcribing) so the user can never be trapped behind the overlay.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;

      if (event.key === "Escape") {
        event.preventDefault();
        handleCancelRef.current();
        return;
      }

      const currentSession = sessionRef.current;
      if (!currentSession || submittingRef.current) return;

      const inTextInput =
        event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;

      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void handleSubmitRef.current();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z" && !inTextInput) {
        event.preventDefault();
        setStrokes((prev) => prev.slice(0, -1));
        return;
      }

      if (inTextInput) return;

      if (event.key === "Tab") {
        event.preventDefault();
        const targets = currentSession.targets;
        if (targets.length === 0) return;
        const idx = targets.findIndex((item) => item.id === targetIdRef.current);
        const safeIdx = idx < 0 ? 0 : idx;
        const next =
          targets[(safeIdx + (event.shiftKey ? targets.length - 1 : 1)) % targets.length];
        if (next) selectTarget(next.id);
        return;
      }

      // Never trigger bare single-key shortcuts when a modifier (Cmd/Ctrl/Alt) is held.
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key >= "1" && event.key <= "9") {
        const target = currentSession.targets[Number(event.key) - 1];
        if (target) {
          event.preventDefault();
          selectTarget(target.id);
        }
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === "d") setTool("circle");
      else if (lower === "r") setTool("box");
      else if (lower === "a") setTool("arrow");
      else if (lower === "c") setCropMode((prev) => (prev === "full" ? "region" : "full"));
      else if (lower === "m" && !voiceRef.current.streamingOnlyProvider) {
        voiceRef.current.toggleMute();
      } else if (event.key === "Backspace" && event.shiftKey) {
        setStrokes([]);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectTarget]);

  const toNormalized = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((event.clientY - rect.top) / Math.max(1, rect.height)),
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || submittingRef.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toNormalized(event);
    if (point.y > 0.82 && !dockAtTop) setDockAtTop(true);
    else if (point.y < 0.18 && dockAtTop) setDockAtTop(false);

    const stroke: AnnotateStroke = {
      id: crypto.randomUUID(),
      tool,
      color,
      widthPx: DEFAULT_STROKE_WIDTH_PX,
      points: [point],
    };
    activeStrokeRef.current = stroke;
    setActiveStroke(stroke);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const current = activeStrokeRef.current;
    if (!current) return;
    const point = toNormalized(event);
    const prev = current.points[current.points.length - 1];
    if (prev && Math.hypot(point.x - prev.x, point.y - prev.y) < 0.002) return;

    const updated: AnnotateStroke = {
      ...current,
      points: current.tool === "circle" ? [...current.points, point] : [current.points[0], point],
    };
    activeStrokeRef.current = updated;
    setActiveStroke(updated);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const current = activeStrokeRef.current;
    if (!current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const finalized: AnnotateStroke = {
      ...current,
      isClosedLoop: current.tool === "circle" ? isClosedCircleLoop(current.points) : false,
    };
    activeStrokeRef.current = null;
    setActiveStroke(null);
    if (finalized.points.length >= 2) {
      setStrokes((prev) => [...prev, finalized]);
    }
  };

  const selectedTarget = useMemo(
    () => session?.targets.find((item) => item.id === selectedTargetId) ?? null,
    [selectedTargetId, session]
  );

  if (!session) {
    return <div className="fixed inset-0 bg-black" />;
  }

  const isListening = voice.status === "recording" || voice.opening;
  const visibleError = submitError || voice.errorMessage;
  const preventFocus = (event: React.MouseEvent) => event.preventDefault();

  return (
    <div className="fixed inset-0 select-none overflow-hidden bg-black">
      {/* Frozen native-resolution screenshot */}
      <img
        src={session.screenshot.dataUrl}
        alt=""
        draggable={false}
        className="pointer-events-none fixed inset-0 h-full w-full object-fill"
      />

      {/* Subtle frame glow so the user knows the screen is frozen and armed */}
      <div className="pointer-events-none fixed inset-0 ring-2 ring-inset ring-red-500/60" />

      {/* Interactive Clicky-style drawing layer */}
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="fixed inset-0 h-full w-full cursor-crosshair touch-none"
      />

      {/* First-stroke hint pill at top when canvas is empty and dock is at bottom */}
      {strokes.length === 0 && !activeStroke && !submitting && !dockAtTop && (
        <div className="pointer-events-none fixed top-5 left-1/2 -translate-x-1/2 rounded-full bg-zinc-950/85 px-4 py-1.5 text-xs font-medium text-white/90 shadow-lg ring-1 ring-white/15 backdrop-blur-md">
          {t("annotate.overlay.hint", {
            defaultValue:
              "Circle what you want to show while speaking · Enter to send · Esc to cancel",
          })}
        </div>
      )}

      {/* Floating compact HUD dock (auto-dodges strokes) */}
      <div
        className={cn(
          "fixed left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-2 transition-all duration-200 max-w-[94vw]",
          dockAtTop ? "top-5" : "bottom-5"
        )}
      >
        {/* Visible voice/submit error banner */}
        {visibleError && (
          <div className="max-w-[520px] rounded-xl bg-red-950/95 px-3.5 py-1.5 text-xs font-medium text-red-100 shadow-lg ring-1 ring-red-400/40 backdrop-blur-md">
            {visibleError}
          </div>
        )}

        {/* Optional quick typed note bar */}
        {noteOpen && (
          <div className="w-[460px] max-w-[90vw] rounded-xl bg-zinc-950/92 p-2 shadow-2xl ring-1 ring-white/15 backdrop-blur-xl">
            <input
              type="text"
              autoFocus
              value={typedNote}
              onChange={(e) => setTypedNote(e.target.value)}
              placeholder={t("annotate.overlay.notePlaceholder", {
                defaultValue: "Add or edit a note to send with your screenshot…",
              })}
              className="w-full bg-transparent px-2 py-1 text-xs text-white placeholder:text-white/40 focus:outline-none"
            />
          </div>
        )}

        {/* Per-app / site remembered target badge (Phase 4) */}
        {suggestedContextLabel && selectedTarget && (
          <div className="rounded-full bg-zinc-950/85 px-3 py-1 text-[11px] font-medium text-emerald-300 shadow-lg ring-1 ring-emerald-400/25 backdrop-blur-md">
            {t("annotate.overlay.lastUsedFor", {
              context: suggestedContextLabel,
              target: selectedTarget.shortLabel,
              defaultValue: `Last used for ${suggestedContextLabel}: ${selectedTarget.shortLabel}`,
            })}
          </div>
        )}

        {/* Target agent selector strip */}
        <div className="flex items-center gap-1 overflow-x-auto rounded-2xl bg-zinc-950/90 px-2 py-1.5 shadow-2xl ring-1 ring-white/15 backdrop-blur-xl max-w-[92vw]">
          {session.targets.map((target, index) => {
            const Icon = targetIcon(target);
            const active = target.id === selectedTargetId;
            return (
              <button
                key={target.id}
                type="button"
                disabled={submitting}
                onMouseDown={preventFocus}
                onClick={() => selectTarget(target.id)}
                title={`${target.label} — ${target.sublabel}`}
                className={cn(
                  "flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-all",
                  active
                    ? "bg-white text-zinc-950 shadow-sm"
                    : "text-white/80 hover:bg-white/10 hover:text-white"
                )}
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full shrink-0",
                    target.running ? "bg-emerald-400" : "bg-white/25"
                  )}
                />
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{target.shortLabel}</span>
                {index < 9 && (
                  <span
                    className={cn(
                      "ml-0.5 text-[10px] font-mono",
                      active ? "text-zinc-500" : "text-white/35"
                    )}
                  >
                    {index + 1}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Main voice + drawing tools + send bar */}
        <div className="flex items-center gap-2 rounded-2xl bg-zinc-950/92 px-3 py-2 text-white shadow-2xl ring-1 ring-white/15 backdrop-blur-xl">
          {/* Voice status & mic toggle */}
          <button
            type="button"
            disabled={submitting || voice.streamingOnlyProvider}
            onMouseDown={preventFocus}
            onClick={voice.toggleMute}
            title={
              voice.streamingOnlyProvider
                ? t("annotate.overlay.streamingUnsupported", {
                    defaultValue:
                      "Voice capture unavailable with streaming-only provider — type a note instead",
                  })
                : isListening
                  ? t("annotate.overlay.muteMic", { defaultValue: "Mute microphone (M)" })
                  : t("annotate.overlay.unmuteMic", { defaultValue: "Start microphone (M)" })
            }
            className={cn(
              "flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
              isListening
                ? "bg-red-500/20 text-red-200 hover:bg-red-500/30"
                : "bg-white/10 text-white/70 hover:bg-white/15"
            )}
          >
            {isListening ? (
              <Mic className="h-3.5 w-3.5 text-red-400" />
            ) : (
              <MicOff className="h-3.5 w-3.5" />
            )}
            <LiveWaveform active={isListening} readLevel={voice.readLevel} />
            <span className="font-mono text-[11px] tabular-nums">
              {isListening
                ? formatElapsed(voice.elapsed)
                : t("annotate.overlay.muted", { defaultValue: "Muted" })}
            </span>
          </button>

          <div className="h-5 w-px bg-white/15" />

          {/* Drawing tools */}
          <div className="flex items-center gap-1">
            {(
              [
                { id: "circle", icon: Circle, label: "Circle (D)" },
                { id: "box", icon: Square, label: "Box (R)" },
                { id: "arrow", icon: ArrowRight, label: "Arrow (A)" },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={submitting}
                  onMouseDown={preventFocus}
                  onClick={() => setTool(item.id)}
                  title={item.label}
                  className={cn(
                    "rounded-lg p-1.5 transition-colors",
                    tool === item.id
                      ? "bg-white text-zinc-950"
                      : "text-white/75 hover:bg-white/10 hover:text-white"
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}
          </div>

          {/* Color swatches */}
          <div className="flex items-center gap-1 px-1">
            {ANNOTATE_COLORS.map((swatch) => (
              <button
                key={swatch.id}
                type="button"
                disabled={submitting}
                onMouseDown={preventFocus}
                onClick={() => setColor(swatch.value)}
                title={swatch.label}
                className={cn(
                  "h-4 w-4 rounded-full transition-transform",
                  color === swatch.value
                    ? "scale-115 ring-2 ring-white ring-offset-1 ring-offset-zinc-950"
                    : "opacity-75 hover:opacity-100"
                )}
                style={{ backgroundColor: swatch.value }}
              />
            ))}
          </div>

          <div className="h-5 w-px bg-white/15" />

          {/* Crop toggle, note, undo, clear */}
          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => setCropMode((prev) => (prev === "full" ? "region" : "full"))}
            title={
              cropMode === "region"
                ? t("annotate.overlay.cropRegion", { defaultValue: "Crop around circles (C)" })
                : t("annotate.overlay.cropFull", { defaultValue: "Full screen with circles (C)" })
            }
            className={cn(
              "flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors",
              cropMode === "region"
                ? "bg-white/20 text-white"
                : "text-white/75 hover:bg-white/10 hover:text-white"
            )}
          >
            {cropMode === "region" ? (
              <Minimize className="h-3.5 w-3.5" />
            ) : (
              <Maximize className="h-3.5 w-3.5" />
            )}
            <span>{cropMode === "region" ? "Crop" : "Full"}</span>
          </button>

          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => setNoteOpen((prev) => !prev)}
            title={t("annotate.overlay.toggleNote", { defaultValue: "Add typed note" })}
            className={cn(
              "rounded-lg p-1.5 transition-colors",
              noteOpen || typedNote
                ? "bg-white/20 text-white"
                : "text-white/75 hover:bg-white/10 hover:text-white"
            )}
          >
            <MessageSquareText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={submitting || strokes.length === 0}
            onMouseDown={preventFocus}
            onClick={() => setStrokes((prev) => prev.slice(0, -1))}
            title={isMac ? "Undo (⌘Z)" : "Undo (Ctrl+Z)"}
            className="rounded-lg p-1.5 text-white/75 hover:bg-white/10 hover:text-white disabled:opacity-30"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={submitting || strokes.length === 0}
            onMouseDown={preventFocus}
            onClick={() => setStrokes([])}
            title={t("annotate.overlay.clear", { defaultValue: "Clear drawings" })}
            className="rounded-lg p-1.5 text-white/75 hover:bg-white/10 hover:text-white disabled:opacity-30"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>

          <div className="h-5 w-px bg-white/15" />

          {/* Cancel (always enabled so user can abort mid-transcription) & Send */}
          <button
            type="button"
            onMouseDown={preventFocus}
            onClick={handleCancel}
            title="Cancel (Esc)"
            className="rounded-xl p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>

          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => void handleSubmit()}
            className="flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-500 disabled:opacity-60"
          >
            <Send className="h-3.5 w-3.5" />
            <span>
              {submitting
                ? t("annotate.overlay.sending", { defaultValue: "Sending…" })
                : selectedTarget
                  ? t("annotate.overlay.sendTo", {
                      target: selectedTarget.shortLabel,
                      defaultValue: `Send to ${selectedTarget.shortLabel}`,
                    })
                  : t("annotate.overlay.send", { defaultValue: "Send" })}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
