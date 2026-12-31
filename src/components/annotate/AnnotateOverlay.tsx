import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Check,
  ChevronUp,
  Circle,
  Code2,
  Copy,
  Edit3,
  Globe,
  Maximize,
  MessageSquareText,
  Mic,
  MicOff,
  Minimize,
  Monitor,
  Plus,
  Send,
  Square,
  Terminal,
  Trash2,
  Undo2,
  X,
} from "../icons";
import { BrandMarkIcon } from "../dictation/BrandMarkIcon";
import { cn } from "../lib/utils";
import { mirrorActiveAccountScope } from "../../lib/accountScopeMirror";
import { useSettingsStore } from "../../stores/settingsStore";
import { getCachedPlatform } from "../../utils/platform";
import type { AnnotateOpenPayload, AnnotateTarget } from "../../types/electron";
import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH_PX,
  applySelectionDrag,
  clamp01,
  drawCleanSelectionOnContext,
  drawStrokesOnContext,
  flattenAnnotatedImage,
  hitTestSelectionRect,
  isClosedCircleLoop,
  strokeIntersectsRect,
  type AnnotateCropMode,
  type AnnotateStroke,
  type AnnotateTool,
  type CropDragKind,
  type NormalizedPoint,
  type NormalizedRect,
} from "./annotateGeometry";
import {
  orderAnnotateTargets,
  resolveInitialAnnotateTarget,
  resolveSourceContextIdentity,
  splitAnnotateTargets,
  summarizeStrokeAnnotations,
} from "./annotateContextMemory";
import { useAnnotateVoice } from "./useAnnotateVoice";

const WAVEFORM_BARS = 7;
// The backdrop behind the frozen screenshot is true black in either theme; no
// token is, and a themed surface would flash white before the image paints.
const BACKDROP_CLASS = "fixed inset-0 bg-black";

// The shortcut letter a key stands for: its own Latin letter, else (Cyrillic,
// Arabic…) the letter at its position, so AZERTY keeps its printed letters.
function shortcutLetter(event: KeyboardEvent): string {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : "";
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function cursorForCropDrag(kind: CropDragKind): string {
  switch (kind) {
    case "nw":
    case "se":
      return "nwse-resize";
    case "ne":
    case "sw":
      return "nesw-resize";
    case "n":
    case "s":
      return "ns-resize";
    case "e":
    case "w":
      return "ew-resize";
    case "move":
      return "move";
    case "new":
      return "crosshair";
  }
}

function targetSupportsNewChat(target: AnnotateTarget | null): boolean {
  if (!target) return false;
  return (
    (target.id === "claude" && target.variant === "desktop") ||
    (target.id === "chatgpt" && target.variant === "desktop")
  );
}

function targetIcon(target: AnnotateTarget) {
  if (target.variant === "assistant") return BrandMarkIcon;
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
            active ? "bg-red-solid" : "bg-text-primary/30"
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
 * an agent target, and press Enter (or the hotkey again) to send.
 */
export default function AnnotateOverlay() {
  const { t } = useTranslation();
  const voice = useAnnotateVoice();

  const [session, setSession] = useState<AnnotateOpenPayload | null>(null);
  const [strokes, setStrokes] = useState<AnnotateStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<AnnotateStroke | null>(null);
  const [tool, setTool] = useState<AnnotateTool>("box");
  const [cropMode, setCropMode] = useState<AnnotateCropMode>(
    () => useSettingsStore.getState().annotateCropMode
  );
  const [newChat, setNewChat] = useState<boolean>(
    () => useSettingsStore.getState().annotateNewChat
  );
  const [selectedTargetId, setSelectedTargetId] = useState<string>("previous");
  const [suggestedContextLabel, setSuggestedContextLabel] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [autoFocusNote, setAutoFocusNote] = useState(false);
  const [typedNote, setTypedNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [dockAtTop, setDockAtTop] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [viewportTick, setViewportTick] = useState(0);
  // Clean-crop state for `assistant-attach` mode (native macOS Cmd+Shift+4 feel).
  const [selectionRect, setSelectionRect] = useState<NormalizedRect | null>(null);
  const [annotateDrawerOpen, setAnnotateDrawerOpen] = useState(false);
  const [cropCursor, setCropCursor] = useState<string>("crosshair");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const veilCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const paintedSessionIdRef = useRef<string | null>(null);
  const activeStrokeRef = useRef<AnnotateStroke | null>(null);
  const selectionDragRef = useRef<{
    kind: CropDragKind;
    start: NormalizedPoint;
    initialRect: NormalizedRect | null;
    clearedOrphans: boolean;
  } | null>(null);
  const selectionRectRef = useRef<NormalizedRect | null>(null);
  selectionRectRef.current = selectionRect;
  const annotateDrawerOpenRef = useRef(annotateDrawerOpen);
  annotateDrawerOpenRef.current = annotateDrawerOpen;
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
  const newChatRef = useRef(newChat);
  newChatRef.current = newChat;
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
    setMoreOpen(false);
  }, []);

  const releaseVeilCanvas = useCallback(() => {
    const veil = veilCanvasRef.current;
    if (veil) {
      veil.width = 0;
      veil.height = 0;
      veilCanvasRef.current = null;
    }
  }, []);

  useEffect(() => () => releaseVeilCanvas(), [releaseVeilCanvas]);

  const handleScreenshotLoad = useCallback((sid: string, img: HTMLImageElement) => {
    if (paintedSessionIdRef.current === sid) return;
    paintedSessionIdRef.current = sid;
    const notifyPainted = () => {
      requestAnimationFrame(() => {
        window.electronAPI?.annotateWindowFrameReady?.(sid);
      });
    };
    const decodePromise = img.decode?.();
    if (decodePromise) {
      decodePromise.then(notifyPainted, notifyPainted);
    } else {
      notifyPainted();
    }
  }, []);

  const resetSessionState = useCallback(() => {
    activeStrokeRef.current = null;
    selectionDragRef.current = null;
    submittingRef.current = false;
    releaseVeilCanvas();
    setActiveStroke(null);
    setStrokes([]);
    setSelectionRect(null);
    setAnnotateDrawerOpen(false);
    setCropCursor("crosshair");
    setTool("box");
    setTypedNote("");
    setNoteOpen(false);
    setAutoFocusNote(false);
    setSubmitting(false);
    setSubmitFailed(false);
    setDockAtTop(false);
    setMoreOpen(false);
    setSuggestedContextLabel(null);
    voiceRef.current.cancel();
    voiceRef.current.clearError();
  }, [releaseVeilCanvas]);

  const handleDismissLocal = useCallback(() => {
    submitGenRef.current += 1;
    resetSessionState();
    setSession(null);
  }, [resetSessionState]);

  // Always cancellable — even mid-transcription or before session arrives —
  // so a full-screen `screen-saver` overlay can never trap the user.
  const handleCancel = useCallback(() => {
    handleDismissLocal();
    void window.electronAPI?.annotateWindowCancel?.();
  }, [handleDismissLocal]);

  const handleSubmit = useCallback(async () => {
    const currentSession = sessionRef.current;
    if (!currentSession || submittingRef.current) return;
    submittingRef.current = true;
    const myGen = ++submitGenRef.current;
    setSubmitting(true);
    setSubmitFailed(false);

    try {
      selectionDragRef.current = null;
      const pending = activeStrokeRef.current;
      activeStrokeRef.current = null;
      setActiveStroke(null);
      let finalStrokes = strokesRef.current;
      if (pending && pending.points.length >= 2) {
        const aspectRatio = window.innerWidth / Math.max(1, window.innerHeight);
        const finalizedPending: AnnotateStroke = {
          ...pending,
          isClosedLoop:
            pending.tool === "circle" ? isClosedCircleLoop(pending.points, aspectRatio) : false,
        };
        const hasUsableSpan =
          finalizedPending.tool === "circle" ||
          Math.hypot(
            finalizedPending.points[finalizedPending.points.length - 1].x -
              finalizedPending.points[0].x,
            finalizedPending.points[finalizedPending.points.length - 1].y -
              finalizedPending.points[0].y
          ) >= 0.004;
        if (hasUsableSpan) {
          finalStrokes = [...strokesRef.current, finalizedPending];
          setStrokes(finalStrokes);
        }
      }

      const isAttachMode = currentSession.mode === "assistant-attach";
      if (isAttachMode) {
        const hasRegion =
          cropModeRef.current === "region" &&
          Boolean(
            selectionRectRef.current &&
            selectionRectRef.current.width > 0 &&
            selectionRectRef.current.height > 0
          );
        const effectiveCropMode: AnnotateCropMode = hasRegion ? "region" : "full";
        const visibleStrokes = hasRegion
          ? finalStrokes.filter((stroke) => strokeIntersectsRect(stroke, selectionRectRef.current!))
          : finalStrokes;
        const flattened = await flattenAnnotatedImage({
          dataUrl: currentSession.screenshot.dataUrl,
          strokes: visibleStrokes,
          cropMode: effectiveCropMode,
          explicitCropRect: hasRegion ? selectionRectRef.current : null,
        });
        if (submitGenRef.current !== myGen) return;

        const result = await window.electronAPI?.annotateWindowSubmit?.({
          sessionId: currentSession.sessionId,
          pngBase64: flattened.pngBase64,
          width: flattened.width,
          height: flattened.height,
          cropMode: effectiveCropMode,
          annotated: visibleStrokes.length > 0,
          annotations: summarizeStrokeAnnotations(visibleStrokes),
          transcript: "",
          targetId: "assistant",
          autoSubmit: false,
          saveCapture: false,
        });
        if (submitGenRef.current !== myGen) return;
        if (!result?.success) {
          const terminalError =
            result?.sessionEnded ||
            result?.error === "stale_session" ||
            result?.error === "policy_blocked" ||
            result?.error === "unauthorized";
          if (terminalError) {
            resetSessionState();
            setSession(null);
            return;
          }
          throw new Error(result?.error);
        }
        resetSessionState();
        setSession(null);
        return;
      }

      const settings = useSettingsStore.getState();
      const effectiveDeliverCropMode: AnnotateCropMode =
        cropModeRef.current === "region" && finalStrokes.length > 0 ? "region" : "full";
      const canOmitScreenshot = settings.annotateOmitEmptyScreenshot && finalStrokes.length === 0;

      const flattenForDelivery = () =>
        flattenAnnotatedImage({
          dataUrl: currentSession.screenshot.dataUrl,
          strokes: finalStrokes,
          cropMode: effectiveDeliverCropMode,
          alsoExportFull: settings.annotateSaveCaptures && effectiveDeliverCropMode === "region",
        });

      let voiceResult;
      let flattened = null;
      if (canOmitScreenshot) {
        voiceResult = await voiceRef.current.stopAndCollect();
      } else {
        [voiceResult, flattened] = await Promise.all([
          voiceRef.current.stopAndCollect(),
          flattenForDelivery(),
        ]);
      }

      if (submitGenRef.current !== myGen) return;

      // If voice transcription failed with an actual error (not silence/mute)
      // and the user hasn't typed a fallback note, keep the overlay open so
      // they see the error and can retry or type instead of sending a blank prompt.
      const extraNote = typedNoteRef.current.trim();
      if (voiceResult.error && !extraNote) {
        submittingRef.current = false;
        setSubmitting(false);
        setAutoFocusNote(true);
        setNoteOpen(true);
        return;
      }

      const combinedTranscript = [voiceResult.text, extraNote].filter(Boolean).join("\n\n");
      const omitScreenshot = canOmitScreenshot && combinedTranscript.length > 0;
      if (!omitScreenshot && !flattened) {
        flattened = await flattenForDelivery();
        if (submitGenRef.current !== myGen) return;
      }
      const targetId = targetIdRef.current;

      const result = await window.electronAPI?.annotateWindowSubmit?.({
        sessionId: currentSession.sessionId,
        ...(omitScreenshot
          ? {
              includeScreenshot: false,
              saveCapture: false,
            }
          : {
              includeScreenshot: true,
              pngBase64: flattened!.pngBase64,
              width: flattened!.width,
              height: flattened!.height,
              cropMode: effectiveDeliverCropMode,
              fullPngBase64: flattened!.fullPngBase64,
              fullWidth: flattened!.fullWidth,
              fullHeight: flattened!.fullHeight,
              saveCapture: settings.annotateSaveCaptures,
            }),
        annotations: summarizeStrokeAnnotations(finalStrokes),
        transcript: combinedTranscript,
        targetId,
        autoSubmit: settings.annotateAutoSubmit,
        newChat: newChatRef.current,
        retentionDays: settings.annotateCaptureRetentionDays,
      });

      if (submitGenRef.current !== myGen) return;
      if (!result?.success) {
        const terminalError =
          result?.sessionEnded ||
          result?.error === "stale_session" ||
          result?.error === "policy_blocked" ||
          result?.error === "unauthorized";
        if (terminalError) {
          resetSessionState();
          setSession(null);
          return;
        }
        throw new Error(result?.error);
      }

      // "previous" is whichever app was in front, not an agent to come back to.
      if (targetId && targetId !== "previous" && targetId !== "clipboard") {
        settings.setAnnotateLastTargetId(targetId);
        const identity = resolveSourceContextIdentity(currentSession.sourceContext);
        if (identity) settings.rememberAnnotateTargetForContext(identity.key, targetId);
      }
      resetSessionState();
      setSession(null);
    } catch {
      // Strokes, note and transcript stay for a retry; the cause may be
      // provider text, so the banner is a fixed message.
      if (submitGenRef.current !== myGen) return;
      submittingRef.current = false;
      setSubmitting(false);
      setSubmitFailed(true);
    }
  }, [resetSessionState]);

  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;
  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;
  const handleDismissLocalRef = useRef(handleDismissLocal);
  handleDismissLocalRef.current = handleDismissLocal;

  // Wire main-process lifecycle events and signal readiness.
  useEffect(() => {
    const unsubOpen = window.electronAPI?.onAnnotateWindowOpen?.((payload) => {
      submitGenRef.current += 1;
      resetSessionState();
      setSession(payload);
      paintedSessionIdRef.current = null;

      if (payload.mode === "assistant-attach") {
        setCropMode("region");
        return;
      }

      const settings = useSettingsStore.getState();
      setCropMode(settings.annotateCropMode);
      setNewChat(
        typeof payload.initialNewChat === "boolean"
          ? payload.initialNewChat
          : settings.annotateNewChat
      );
      const forcedTarget = payload.initialTargetId
        ? payload.targets.find((item) => item.id === payload.initialTargetId)
        : null;
      if (forcedTarget) {
        setSelectedTargetId(forcedTarget.id);
        setSuggestedContextLabel(null);
      } else {
        const initial = resolveInitialAnnotateTarget({
          targets: payload.targets,
          sourceContext: payload.sourceContext,
          defaultTarget: settings.annotateDefaultTarget,
          lastTargetId: settings.annotateLastTargetId,
          targetByContext: settings.annotateTargetByContext,
        });
        setSelectedTargetId(initial.targetId);
        setSuggestedContextLabel(initial.suggestedLabel);
      }
      if (payload.initialNote) {
        setTypedNote(payload.initialNote);
        setAutoFocusNote(false);
        setNoteOpen(true);
      }
      // When a prompt was already dictated via Voice Assistant (initialNote),
      // start muted so room noise doesn't pollute the pre-filled prompt; the
      // user can still unmute (M / Mic button) if they want to add more.
      if (voiceRef.current.streamingOnlyProvider) {
        setAutoFocusNote(!payload.initialNote);
        setNoteOpen(true);
      } else if (!payload.initialNote) {
        void voiceRef.current.start({ queueIfBusy: true });
      }
    });

    const unsubConfirm = window.electronAPI?.onAnnotateWindowConfirm?.(() => {
      void handleSubmitRef.current();
    });

    const unsubDismiss = window.electronAPI?.onAnnotateWindowDismiss?.(() => {
      handleDismissLocalRef.current();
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
    if (!veilCanvasRef.current && typeof document !== "undefined") {
      veilCanvasRef.current = document.createElement("canvas");
    }
    if (session.mode === "assistant-attach") {
      drawCleanSelectionOnContext(ctx, selectionRect, cssWidth, cssHeight, {
        fullScreenSelected: cropMode === "full",
        showHandles: !annotateDrawerOpen,
        dpr,
        veilCanvas: veilCanvasRef.current,
      });
      if (allStrokes.length > 0) {
        drawStrokesOnContext(ctx, allStrokes, cssWidth, cssHeight, {
          spotlight: false,
          dpr,
        });
      }
    } else {
      drawStrokesOnContext(ctx, allStrokes, cssWidth, cssHeight, {
        spotlight: true,
        dpr,
        veilCanvas: veilCanvasRef.current,
      });
    }
  }, [activeStroke, annotateDrawerOpen, cropMode, selectionRect, session, strokes, viewportTick]);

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
        if (event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        void handleSubmitRef.current();
        return;
      }

      const letter = shortcutLetter(event);
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        letter === "z" &&
        !inTextInput
      ) {
        event.preventDefault();
        if (currentSession.mode === "assistant-attach" && strokesRef.current.length === 0) {
          setSelectionRect(null);
        } else {
          setStrokes((prev) => prev.slice(0, -1));
        }
        return;
      }

      if (inTextInput) return;

      if (currentSession.mode === "assistant-attach") {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if ((letter === "f" || letter === "c") && !event.repeat) {
          setCropMode((prev) => (prev === "full" ? "region" : "full"));
        } else if (annotateDrawerOpenRef.current) {
          if (letter === "d") setTool("circle");
          else if (letter === "r") setTool("box");
          else if (letter === "a") setTool("arrow");
          else if (event.key === "Backspace" && event.shiftKey) setStrokes([]);
        }
        return;
      }

      if (event.key === "Tab") {
        event.preventDefault();
        const ordered = orderAnnotateTargets(currentSession.targets);
        if (ordered.length === 0) return;
        const idx = ordered.findIndex((item) => item.id === targetIdRef.current);
        const safeIdx = idx < 0 ? 0 : idx;
        const next =
          ordered[(safeIdx + (event.shiftKey ? ordered.length - 1 : 1)) % ordered.length];
        if (next) selectTarget(next.id);
        return;
      }

      // Never trigger bare single-key shortcuts when a modifier (Cmd/Ctrl/Alt) is held.
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const digitFromKey = event.key >= "1" && event.key <= "5" ? Number(event.key) : null;
      const digitFromCode =
        digitFromKey === null && /^Digit[1-5]$/.test(event.code)
          ? Number(event.code.slice(5))
          : null;
      const targetDigit = digitFromKey ?? digitFromCode;
      if (targetDigit !== null) {
        const target = splitAnnotateTargets(currentSession.targets, targetIdRef.current).visible[
          targetDigit - 1
        ];
        if (target) {
          event.preventDefault();
          selectTarget(target.id);
        }
        return;
      }

      if (letter === "d") setTool("circle");
      else if (letter === "r") setTool("box");
      else if (letter === "a") setTool("arrow");
      else if (letter === "c" && !event.repeat)
        setCropMode((prev) => (prev === "full" ? "region" : "full"));
      else if (letter === "n" && !event.repeat) {
        const activeTarget =
          currentSession.targets.find((item) => item.id === targetIdRef.current) ?? null;
        if (targetSupportsNewChat(activeTarget)) setNewChat((prev) => !prev);
      } else if (letter === "m" && !event.repeat) voiceRef.current.toggleMute();
      else if (event.key === "Backspace" && event.shiftKey) setStrokes([]);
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
    setMoreOpen(false);
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toNormalized(event);

    if (sessionRef.current?.mode === "assistant-attach" && !annotateDrawerOpenRef.current) {
      const rect = event.currentTarget.getBoundingClientRect();
      const kind =
        cropModeRef.current === "full"
          ? "new"
          : hitTestSelectionRect(point, selectionRectRef.current, rect.width, rect.height);
      selectionDragRef.current = {
        kind,
        start: point,
        initialRect: selectionRectRef.current,
        clearedOrphans: false,
      };
      setCropCursor(cursorForCropDrag(kind));
      if (cropModeRef.current === "full") setCropMode("region");
      return;
    }

    if (point.y > 0.82 && !dockAtTop) setDockAtTop(true);
    else if (point.y < 0.18 && dockAtTop) setDockAtTop(false);

    const stroke: AnnotateStroke = {
      id: crypto.randomUUID(),
      tool,
      color: DEFAULT_STROKE_COLOR,
      widthPx: DEFAULT_STROKE_WIDTH_PX,
      points: [point],
    };
    activeStrokeRef.current = stroke;
    setActiveStroke(stroke);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (submittingRef.current) return;
    const drag = selectionDragRef.current;
    if (drag) {
      const point = toNormalized(event);
      const next = applySelectionDrag(drag.kind, drag.initialRect, drag.start, point);
      if (next) {
        // Replacing an existing crop box with a fresh drag elsewhere clears
        // strokes from the old crop so annotations aren't stranded outside.
        if (
          drag.kind === "new" &&
          drag.initialRect !== null &&
          !drag.clearedOrphans &&
          strokesRef.current.length > 0
        ) {
          drag.clearedOrphans = true;
          setStrokes([]);
        }
        setSelectionRect(next);
      }
      return;
    }

    if (
      sessionRef.current?.mode === "assistant-attach" &&
      !annotateDrawerOpenRef.current &&
      !activeStrokeRef.current
    ) {
      const rect = event.currentTarget.getBoundingClientRect();
      const point = toNormalized(event);
      const kind =
        cropModeRef.current === "full"
          ? "new"
          : hitTestSelectionRect(point, selectionRectRef.current, rect.width, rect.height);
      const nextCursor = cursorForCropDrag(kind);
      setCropCursor((prev) => (prev === nextCursor ? prev : nextCursor));
      return;
    }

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
    if (selectionDragRef.current) {
      selectionDragRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      return;
    }

    const current = activeStrokeRef.current;
    if (!current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const aspectRatio = window.innerWidth / Math.max(1, window.innerHeight);
    const finalized: AnnotateStroke = {
      ...current,
      isClosedLoop:
        current.tool === "circle" ? isClosedCircleLoop(current.points, aspectRatio) : false,
    };
    activeStrokeRef.current = null;
    setActiveStroke(null);
    const hasUsableSpan =
      finalized.tool === "circle"
        ? finalized.points.length >= 2
        : finalized.points.length >= 2 &&
          Math.hypot(
            finalized.points[finalized.points.length - 1].x - finalized.points[0].x,
            finalized.points[finalized.points.length - 1].y - finalized.points[0].y
          ) >= 0.004;
    if (hasUsableSpan) {
      setStrokes((prev) => [...prev, finalized]);
    }
  };

  const selectedTarget = useMemo(
    () => session?.targets.find((item) => item.id === selectedTargetId) ?? null,
    [selectedTargetId, session]
  );
  const { visible: visibleTargets, overflow: overflowTargets } = useMemo(
    () => splitAnnotateTargets(session?.targets ?? [], selectedTargetId),
    [selectedTargetId, session]
  );

  if (!session) {
    return <div className={BACKDROP_CLASS} />;
  }

  const isAttachMode = session.mode === "assistant-attach";
  const topInsetPx = session.topInsetPx ?? 20;
  const isListening = voice.status === "recording" || voice.opening;
  const visibleError = submitFailed
    ? t("annotate.errors.sendFailed")
    : voice.errorKey && t(voice.errorKey);
  const preventFocus = (event: React.MouseEvent) => event.preventDefault();
  const micLabel = voice.streamingOnlyProvider
    ? t("annotate.overlay.streamingUnsupported")
    : isListening
      ? t("annotate.overlay.muteMic")
      : t("annotate.overlay.unmuteMic");
  const cropLabel =
    cropMode === "region" ? t("annotate.overlay.cropRegion") : t("annotate.overlay.cropFull");
  const undoLabel = t("annotate.overlay.undo", { shortcut: isMac ? "⌘Z" : "Ctrl+Z" });
  const tools = [
    { id: "circle", icon: Circle, label: t("annotate.overlay.tools.circle") },
    { id: "box", icon: Square, label: t("annotate.overlay.tools.box") },
    { id: "arrow", icon: ArrowRight, label: t("annotate.overlay.tools.arrow") },
  ] as const;
  const panel = "bg-surface-primary/90 shadow-2xl ring-1 ring-border-default backdrop-blur-xl";
  const idleButton = "text-secondary hover:bg-state-hover hover:text-primary";
  const iconButton = cn("rounded-lg p-1.5 transition-colors disabled:opacity-30", idleButton);

  if (isAttachMode) {
    const hasRegion =
      cropMode === "region" &&
      Boolean(selectionRect && selectionRect.width > 0 && selectionRect.height > 0);
    const scaleFactor = session.screenshot.scaleFactor || 1;
    const logicalW =
      session.screenshot.displayBounds?.width > 0
        ? session.screenshot.displayBounds.width
        : session.screenshot.width / scaleFactor;
    const logicalH =
      session.screenshot.displayBounds?.height > 0
        ? session.screenshot.displayBounds.height
        : session.screenshot.height / scaleFactor;
    const regionPxW = hasRegion
      ? Math.max(1, Math.round(selectionRect!.width * logicalW))
      : Math.round(logicalW);
    const regionPxH = hasRegion
      ? Math.max(1, Math.round(selectionRect!.height * logicalH))
      : Math.round(logicalH);
    const viewW = typeof window !== "undefined" ? window.innerWidth : 1440;
    const viewH = typeof window !== "undefined" ? window.innerHeight : 900;
    const selBottomPx = hasRegion ? (selectionRect!.y + selectionRect!.height) * viewH : viewH;
    const selCenterPx = hasRegion
      ? (selectionRect!.x + selectionRect!.width / 2) * viewW
      : viewW / 2;
    const pillClearanceBottom = session.agentPillElevated
      ? (session.agentPillClearancePx ?? 140)
      : 20;
    const actionBarHeight = submitFailed ? 116 : 76;
    const anchorBelowSelection =
      hasRegion &&
      selBottomPx + actionBarHeight < viewH - pillClearanceBottom &&
      !annotateDrawerOpen;
    const barHalfMargin = Math.min(220, Math.max(12, Math.floor(viewW / 2) - 12));
    const barLeft = Math.max(barHalfMargin, Math.min(viewW - barHalfMargin, selCenterPx));
    const showOverlayRecordingBadge =
      Boolean(session.agentRecording) && (!session.agentPillElevated || !isMac);

    return (
      <div className={cn(BACKDROP_CLASS, "select-none overflow-hidden")}>
        <img
          key={session.sessionId}
          src={session.screenshot.dataUrl}
          alt=""
          draggable={false}
          onLoad={(event) => handleScreenshotLoad(session.sessionId, event.currentTarget)}
          className="pointer-events-none fixed inset-0 h-full w-full object-fill"
        />

        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          style={{ cursor: annotateDrawerOpen ? "crosshair" : cropCursor }}
          className="fixed inset-0 h-full w-full touch-none"
        />

        {showOverlayRecordingBadge && (
          <div
            style={{ top: `${topInsetPx}px` }}
            className={cn(
              "pointer-events-none fixed left-5 z-20 flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium text-primary",
              panel
            )}
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-red-solid" aria-hidden="true" />
            <span>{t("annotate.overlay.assistantListening")}</span>
          </div>
        )}

        {!hasRegion && cropMode === "region" && !submitting && (
          <div
            style={{ top: `${topInsetPx}px` }}
            className={cn(
              "pointer-events-none fixed left-1/2 -translate-x-1/2 rounded-full px-4 py-1.5 text-xs font-medium text-primary",
              panel
            )}
          >
            {t("annotate.overlay.attachHint")}
          </div>
        )}

        {hasRegion && (
          <div
            className="pointer-events-none fixed z-10 rounded-md bg-black/75 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-white shadow-sm"
            style={{
              left: `${Math.min(viewW - 96, Math.max(8, selectionRect!.x * viewW))}px`,
              top: `${Math.max(topInsetPx, selectionRect!.y * viewH - 26)}px`,
            }}
          >
            {regionPxW} × {regionPxH}
          </div>
        )}

        <div
          className="fixed z-20 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col items-center gap-2 transition-all duration-150"
          style={
            anchorBelowSelection
              ? { left: `${barLeft}px`, top: `${Math.max(topInsetPx, selBottomPx + 12)}px` }
              : { left: "50%", bottom: `${pillClearanceBottom}px` }
          }
        >
          {submitFailed && (
            <div
              role="alert"
              className="max-w-[420px] rounded-xl bg-red-surface px-3.5 py-1.5 text-xs font-medium text-red shadow-lg ring-1 ring-red-border"
            >
              {t("annotate.errors.sendFailed")}
            </div>
          )}

          {annotateDrawerOpen && (
            <div className={cn("flex items-center gap-1.5 rounded-2xl px-2.5 py-1.5", panel)}>
              {tools.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={submitting}
                    onMouseDown={preventFocus}
                    onClick={() => setTool(item.id)}
                    title={item.label}
                    aria-label={item.label}
                    aria-pressed={tool === item.id}
                    className={cn(
                      "rounded-lg p-1.5 transition-colors",
                      tool === item.id ? "bg-text-primary text-surface-primary" : idleButton
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </button>
                );
              })}

              <div className="mx-0.5 h-4 w-px bg-border-default" />

              <button
                type="button"
                disabled={submitting || strokes.length === 0}
                onMouseDown={preventFocus}
                onClick={() => setStrokes((prev) => prev.slice(0, -1))}
                title={undoLabel}
                aria-label={undoLabel}
                className={iconButton}
              >
                <Undo2 className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                disabled={submitting || strokes.length === 0}
                onMouseDown={preventFocus}
                onClick={() => setStrokes([])}
                title={t("annotate.overlay.clear")}
                aria-label={t("annotate.overlay.clear")}
                className={iconButton}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div
            className={cn(
              "flex items-center gap-1.5 rounded-2xl px-2.5 py-1.5 text-primary",
              panel
            )}
          >
            <button
              type="button"
              disabled={submitting}
              onMouseDown={preventFocus}
              onClick={() => void handleSubmit()}
              className="flex items-center gap-1.5 rounded-xl bg-brand-solid px-3 py-1.5 text-xs font-semibold text-on-solid shadow-sm transition-colors hover:bg-brand-solid/90 disabled:opacity-60"
            >
              <Check className="h-3.5 w-3.5" />
              <span>
                {submitting
                  ? t("annotate.overlay.attaching")
                  : hasRegion
                    ? t("annotate.overlay.attach")
                    : t("annotate.overlay.attachFullScreen")}
              </span>
            </button>

            <button
              type="button"
              disabled={submitting}
              onMouseDown={preventFocus}
              onClick={() => setAnnotateDrawerOpen((prev) => !prev)}
              aria-pressed={annotateDrawerOpen}
              title={t("annotate.overlay.annotateToggle")}
              className={cn(
                "flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors",
                annotateDrawerOpen || strokes.length > 0
                  ? "bg-text-primary/15 text-primary"
                  : idleButton
              )}
            >
              <Edit3 className="h-3.5 w-3.5" />
              <span>{t("annotate.overlay.annotateToggle")}</span>
            </button>

            <button
              type="button"
              disabled={submitting}
              onMouseDown={preventFocus}
              onClick={() => setCropMode((prev) => (prev === "full" ? "region" : "full"))}
              title={cropLabel}
              aria-label={cropLabel}
              className={cn(
                "flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors",
                cropMode === "full" ? "bg-text-primary/15 text-primary" : idleButton
              )}
            >
              {cropMode === "full" ? (
                <Minimize className="h-3.5 w-3.5" />
              ) : (
                <Maximize className="h-3.5 w-3.5" />
              )}
              <span>
                {cropMode === "full"
                  ? t("annotate.overlay.cropRegionAction")
                  : t("annotate.overlay.fullScreenAction")}
              </span>
            </button>

            <div className="mx-0.5 h-4 w-px bg-border-default" />

            <button
              type="button"
              onMouseDown={preventFocus}
              onClick={handleCancel}
              title={t("annotate.overlay.cancel")}
              aria-label={t("annotate.overlay.cancel")}
              className={cn("rounded-xl p-1.5", idleButton)}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={cn(BACKDROP_CLASS, "select-none overflow-hidden")}>
      {/* Frozen native-resolution screenshot */}
      <img
        key={session.sessionId}
        src={session.screenshot.dataUrl}
        alt=""
        draggable={false}
        onLoad={(event) => handleScreenshotLoad(session.sessionId, event.currentTarget)}
        className="pointer-events-none fixed inset-0 h-full w-full object-fill"
      />

      {/* Subtle frame glow so the user knows the screen is frozen and armed */}
      <div className="pointer-events-none fixed inset-0 ring-2 ring-inset ring-red-solid/60" />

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
        <div
          style={{ top: `${topInsetPx}px` }}
          className={cn(
            "pointer-events-none fixed left-1/2 -translate-x-1/2 rounded-full px-4 py-1.5 text-xs font-medium text-primary",
            panel
          )}
        >
          {t("annotate.overlay.hint")}
        </div>
      )}

      {/* Floating compact HUD dock (auto-dodges strokes) */}
      <div
        style={dockAtTop ? { top: `${topInsetPx}px` } : undefined}
        className={cn(
          "fixed left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 transition-all duration-200 max-w-[94vw]",
          dockAtTop ? "flex-col-reverse" : "bottom-5 flex-col"
        )}
      >
        {/* Visible voice/submit error banner */}
        {visibleError && (
          <div
            role="alert"
            className="max-w-[520px] rounded-xl bg-red-surface px-3.5 py-1.5 text-xs font-medium text-red shadow-lg ring-1 ring-red-border"
          >
            {visibleError}
          </div>
        )}

        {/* Optional quick typed note bar */}
        {noteOpen && (
          <div className={cn("w-[460px] max-w-[90vw] rounded-xl p-2", panel)}>
            <input
              type="text"
              dir="auto"
              autoFocus={autoFocusNote}
              value={typedNote}
              onChange={(e) => setTypedNote(e.target.value)}
              placeholder={t("annotate.overlay.notePlaceholder")}
              aria-label={t("annotate.overlay.toggleNote")}
              className="input-inline w-full bg-transparent px-2 py-1 text-xs text-primary placeholder:text-tertiary focus:outline-none"
            />
          </div>
        )}

        {/* Per-app / site remembered target badge (Phase 4) */}
        {suggestedContextLabel && selectedTarget && (
          <div className="rounded-full bg-green-surface px-3 py-1 text-[11px] font-medium text-green shadow-lg ring-1 ring-green-border">
            {t("annotate.overlay.lastUsedFor", {
              context: "__CTX__",
              target: "__TGT__",
            })
              .split(/(__CTX__|__TGT__)/)
              .map((part, idx) =>
                part === "__CTX__" ? (
                  <bdi key={idx} dir="auto">
                    {suggestedContextLabel}
                  </bdi>
                ) : part === "__TGT__" ? (
                  <bdi key={idx} dir="auto">
                    {selectedTarget.shortLabel}
                  </bdi>
                ) : (
                  <React.Fragment key={idx}>{part}</React.Fragment>
                )
              )}
          </div>
        )}

        {moreOpen && overflowTargets.length > 0 && (
          <div className={cn("flex max-h-[40vh] flex-col overflow-y-auto rounded-2xl p-1", panel)}>
            {overflowTargets.map((target) => {
              const Icon = targetIcon(target);
              return (
                <button
                  key={target.id}
                  type="button"
                  disabled={submitting}
                  onMouseDown={preventFocus}
                  onClick={() => selectTarget(target.id)}
                  className={cn(
                    "flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-start text-xs font-medium whitespace-nowrap transition-all",
                    idleButton
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      target.running ? "bg-green-solid" : "bg-text-primary/25"
                    )}
                  />
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{target.label}</span>
                  <span className="ms-auto ps-3 text-[10px] text-tertiary">{target.sublabel}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Target agent selector strip */}
        <div
          className={cn(
            "flex items-center gap-1 overflow-x-auto rounded-2xl px-2 py-1.5 max-w-[92vw]",
            panel
          )}
        >
          {visibleTargets.map((target, index) => {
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
                  active ? "bg-text-primary text-surface-primary shadow-sm" : idleButton
                )}
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full shrink-0",
                    target.running ? "bg-green-solid" : "bg-text-primary/25"
                  )}
                />
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{target.shortLabel}</span>
                <span className="ms-0.5 text-[10px] font-mono opacity-50">{index + 1}</span>
              </button>
            );
          })}
          {overflowTargets.length > 0 && (
            <button
              type="button"
              disabled={submitting}
              aria-expanded={moreOpen}
              onMouseDown={preventFocus}
              onClick={() => setMoreOpen((open) => !open)}
              className={cn(
                "flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-all",
                moreOpen ? "bg-text-primary/20 text-primary" : idleButton
              )}
            >
              <span>{t("annotate.overlay.moreTargets")}</span>
              <ChevronUp
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  (dockAtTop ? !moreOpen : moreOpen) && "rotate-180"
                )}
              />
            </button>
          )}
        </div>

        {/* Main voice + drawing tools + send bar */}
        <div
          className={cn(
            "flex max-w-[92vw] items-center gap-2 overflow-x-auto rounded-2xl px-3 py-2 text-primary",
            panel
          )}
        >
          {/* Voice status & mic toggle */}
          <button
            type="button"
            disabled={submitting || voice.streamingOnlyProvider}
            onMouseDown={preventFocus}
            onClick={voice.toggleMute}
            title={micLabel}
            aria-label={micLabel}
            className={cn(
              "flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
              isListening || voice.resumeQueued
                ? "bg-red-surface text-red hover:bg-red-solid/20"
                : "bg-state-hover text-secondary hover:bg-text-primary/15"
            )}
          >
            {isListening || voice.resumeQueued ? (
              <Mic className="h-3.5 w-3.5 text-red-solid" />
            ) : (
              <MicOff className="h-3.5 w-3.5" />
            )}
            <LiveWaveform active={isListening} readLevel={voice.readLevel} />
            <span className="font-mono text-[11px] tabular-nums">
              {isListening
                ? formatElapsed(voice.elapsed)
                : voice.resumeQueued
                  ? "…"
                  : t("annotate.overlay.muted")}
            </span>
          </button>

          <div className="h-5 w-px bg-border-default" />

          {/* Drawing tools */}
          <div className="flex items-center gap-1">
            {tools.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={submitting}
                  onMouseDown={preventFocus}
                  onClick={() => setTool(item.id)}
                  title={item.label}
                  aria-label={item.label}
                  aria-pressed={tool === item.id}
                  className={cn(
                    "rounded-lg p-1.5 transition-colors",
                    tool === item.id ? "bg-text-primary text-surface-primary" : idleButton
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}
          </div>

          <div className="h-5 w-px bg-border-default" />

          {/* Crop toggle, note, undo, clear */}
          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => setCropMode((prev) => (prev === "full" ? "region" : "full"))}
            title={cropLabel}
            aria-label={cropLabel}
            className={cn(
              "flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors",
              cropMode === "region" ? "bg-text-primary/20 text-primary" : idleButton
            )}
          >
            {cropMode === "region" ? (
              <Minimize className="h-3.5 w-3.5" />
            ) : (
              <Maximize className="h-3.5 w-3.5" />
            )}
            <span>
              {cropMode === "region"
                ? t("annotate.overlay.cropShort")
                : t("annotate.overlay.fullShort")}
            </span>
          </button>

          {targetSupportsNewChat(selectedTarget) && (
            <button
              type="button"
              disabled={submitting}
              onMouseDown={preventFocus}
              onClick={() => setNewChat((prev) => !prev)}
              title={t("annotate.overlay.newChatToggle")}
              aria-label={t("annotate.overlay.newChatToggle")}
              aria-pressed={newChat}
              className={cn(
                "flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors",
                newChat ? "bg-text-primary/20 text-primary" : idleButton
              )}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("annotate.overlay.newChatShort")}</span>
            </button>
          )}

          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => {
              setNoteOpen((prev) => {
                const next = !prev;
                if (next) setAutoFocusNote(true);
                return next;
              });
            }}
            title={t("annotate.overlay.toggleNote")}
            aria-label={t("annotate.overlay.toggleNote")}
            aria-expanded={noteOpen}
            className={cn(
              "rounded-lg p-1.5 transition-colors",
              noteOpen || typedNote ? "bg-text-primary/20 text-primary" : idleButton
            )}
          >
            <MessageSquareText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={submitting || strokes.length === 0}
            onMouseDown={preventFocus}
            onClick={() => setStrokes((prev) => prev.slice(0, -1))}
            title={undoLabel}
            aria-label={undoLabel}
            className={iconButton}
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={submitting || strokes.length === 0}
            onMouseDown={preventFocus}
            onClick={() => setStrokes([])}
            title={t("annotate.overlay.clear")}
            aria-label={t("annotate.overlay.clear")}
            className={iconButton}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>

          <div className="h-5 w-px bg-border-default" />

          {/* Cancel (always enabled so user can abort mid-transcription) & Send */}
          <button
            type="button"
            onMouseDown={preventFocus}
            onClick={handleCancel}
            title={t("annotate.overlay.cancel")}
            aria-label={t("annotate.overlay.cancel")}
            className={cn("rounded-xl p-1.5", idleButton)}
          >
            <X className="h-4 w-4" />
          </button>

          <button
            type="button"
            disabled={submitting}
            onMouseDown={preventFocus}
            onClick={() => void handleSubmit()}
            className="flex items-center gap-1.5 rounded-xl bg-brand-solid px-3 py-1.5 text-xs font-semibold text-on-solid shadow-sm transition-colors hover:bg-brand-solid/90 disabled:opacity-60"
          >
            <Send className="h-3.5 w-3.5" />
            <span>
              {submitting
                ? t("annotate.overlay.sending")
                : selectedTarget
                  ? t("annotate.overlay.sendTo", { target: selectedTarget.shortLabel })
                  : t("annotate.overlay.send")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
