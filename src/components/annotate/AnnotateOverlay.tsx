import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useAgentVoice } from "../agent/useAgentVoice";
import { getSettings, useSettingsStore } from "../../stores/settingsStore";
import { usePolicyStore } from "../../stores/policyStore";
import { isTranscriptionContextAllowed } from "../../stores/policyRules";
import {
  allowsPersonalDictationCleanup,
  isManagedTranscriptionActive,
} from "../../services/managedTranscription";
import { getCachedPlatform } from "../../utils/platform";
import { formatHotkeyLabel, parseHotkeyList } from "../../utils/hotkeys";
import logger from "../../utils/logger";
import type {
  AgentVoiceState,
  AnnotateOverlayOpenPayload,
  AnnotateOverlaySubmitResult,
} from "../../types/electron";
import AnnotateCanvas from "./AnnotateCanvas";
import AnnotateToolbar from "./AnnotateToolbar";
import AnnotateStatus, { type AnnotateVoicePhase } from "./AnnotateStatus";
import {
  beginStroke,
  canRedo,
  canUndo,
  cancelStroke,
  clearStrokes,
  commitStroke,
  createAnnotateHistory,
  extendStroke,
  redo,
  undo,
  type AnnotateHistory,
  type AnnotatePoint,
} from "./annotateModel.ts";
import { computeOutputSize, flattenAnnotation, type AnnotateSize } from "./annotateGeometry.ts";
import { resolveAnnotateShortcut } from "./annotateShortcuts.ts";
import {
  DEFAULT_ANNOTATE_COLOR,
  DEFAULT_ANNOTATE_TOOL,
  DEFAULT_ANNOTATE_WIDTH,
  nextAnnotateWidth,
  type AnnotateColorId,
  type AnnotateTool,
  type AnnotateWidth,
} from "./annotatePalette.ts";
import "../../styles/annotate-overlay.css";

type OverlaySession = Pick<AnnotateOverlayOpenPayload, "sessionId" | "imagePx">;

/** Drawing, then stopping the take and flattening, then waiting on main's delivery. */
type OverlayPhase = "drawing" | "finishing" | "delivering";

// A hidden window may never run a frame; main only shows it once told.
const PAINT_FALLBACK_MS = 100;

const reportToAnnotateOverlay = (state: AgentVoiceState, attempt: string) =>
  window.electronAPI?.annotateSetVoiceState?.(state, attempt);

// The dictation window's start check (useAudioRecording.isDictationRecordingAllowed):
// an annotate take is dictation for policy.
function isAnnotateTakeAllowed(): boolean {
  return (
    isManagedTranscriptionActive() ||
    isTranscriptionContextAllowed(
      usePolicyStore.getState(),
      getSettings(),
      "dictation",
      allowsPersonalDictationCleanup
    )
  );
}

function readViewSize(): AnnotateSize {
  return { width: window.innerWidth || 1, height: window.innerHeight || 1 };
}

function afterNextFrame(callback: () => void): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    callback();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => run());
  setTimeout(run, PAINT_FALLBACK_MS);
}

function hasOpenPopover(): boolean {
  return Boolean(
    document.querySelector('[data-radix-popper-content-wrapper], [role="menu"], [role="listbox"]')
  );
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"));
}

/**
 * The annotate overlay (`?annotate=true`, experimental): main sends the
 * screenshot of the display under the cursor, this window draws it, says it
 * painted (main shows it only then), and records a voice take while the user
 * draws. Enter, Done or a second hotkey press flattens the drawing and hands
 * the PNG and transcript to main; Esc, Cancel or the cancel hotkey drops both.
 */
export default function AnnotateOverlay(): ReactElement {
  const [session, setSession] = useState<OverlaySession | null>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [history, setHistory] = useState<AnnotateHistory>(createAnnotateHistory);
  const [tool, setTool] = useState<AnnotateTool>(DEFAULT_ANNOTATE_TOOL);
  const [color, setColor] = useState<AnnotateColorId>(DEFAULT_ANNOTATE_COLOR);
  const [width, setWidth] = useState<AnnotateWidth>(DEFAULT_ANNOTATE_WIDTH);
  const [phase, setPhase] = useState<OverlayPhase>("drawing");
  const [painted, setPainted] = useState(false);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  const [viewSize, setViewSize] = useState<AnnotateSize>(readViewSize);
  const annotateKey = useSettingsStore((s) => s.annotateKey);

  const sessionRef = useRef<OverlaySession | null>(null);
  const imageRef = useRef<ImageBitmap | null>(null);
  const historyRef = useRef(history);
  historyRef.current = history;
  const viewSizeRef = useRef(viewSize);
  viewSizeRef.current = viewSize;
  const transcriptRef = useRef("");
  const finishingRef = useRef(false);
  const paintedRef = useRef<string | null>(null);
  const takeStartedRef = useRef<string | null>(null);
  const idleWaitersRef = useRef<Array<() => void>>([]);

  const voice = useAgentVoice({
    reportVoiceState: reportToAnnotateOverlay,
    onTranscript: (text) => {
      transcriptRef.current = text;
    },
    onEmpty: () => {
      transcriptRef.current = "";
      setNoticeKey("annotate.status.nothingHeard");
    },
    onError: () => setNoticeKey("annotate.status.transcriptionFailed"),
    onMicError: () => setNoticeKey("annotate.status.micUnavailable"),
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const voiceIdle = voice.status === "idle" && !voice.opening;

  useEffect(() => {
    if (!voiceIdle) return;
    const waiters = idleWaitersRef.current;
    idleWaitersRef.current = [];
    waiters.forEach((resolve) => resolve());
  }, [voiceIdle]);

  // Resolves once the take has been transcribed or dropped. Called right after
  // stop(), so a recording take is still "recording" and is waited for.
  const waitForIdle = useCallback(
    () =>
      new Promise<void>((resolve) => {
        const current = voiceRef.current;
        if (current.status === "idle" && !current.opening) resolve();
        else idleWaitersRef.current.push(resolve);
      }),
    []
  );

  const replaceImage = useCallback((next: ImageBitmap | null) => {
    if (imageRef.current && imageRef.current !== next) imageRef.current.close?.();
    imageRef.current = next;
    setImage(next);
  }, []);

  const reset = useCallback(() => {
    sessionRef.current = null;
    finishingRef.current = false;
    paintedRef.current = null;
    takeStartedRef.current = null;
    transcriptRef.current = "";
    setSession(null);
    setHistory(createAnnotateHistory());
    setPhase("drawing");
    setPainted(false);
    setNoticeKey(null);
    replaceImage(null);
  }, [replaceImage]);

  const open = useCallback(
    async (payload: AnnotateOverlayOpenPayload) => {
      if (!payload?.sessionId || !(payload.image instanceof Uint8Array)) return;
      // A take left from an earlier session never carries over.
      if (sessionRef.current) voiceRef.current.cancel();
      reset();
      const next: OverlaySession = { sessionId: payload.sessionId, imagePx: payload.imagePx };
      sessionRef.current = next;
      setTool(DEFAULT_ANNOTATE_TOOL);
      setColor(DEFAULT_ANNOTATE_COLOR);
      setWidth(DEFAULT_ANNOTATE_WIDTH);
      setViewSize(readViewSize());
      try {
        const bitmap = await createImageBitmap(
          new Blob([payload.image as Uint8Array<ArrayBuffer>], { type: "image/png" })
        );
        if (sessionRef.current !== next) {
          bitmap.close?.();
          return;
        }
        setSession(next);
        replaceImage(bitmap);
      } catch (error) {
        // Never painted: main's paint timeout ends the session and says so.
        logger.warn(
          "Annotate screenshot did not decode",
          { error: (error as Error)?.name ?? null },
          "annotate"
        );
      }
    },
    [replaceImage, reset]
  );

  const handleImageDrawn = useCallback(() => {
    const current = sessionRef.current;
    if (!current || paintedRef.current === current.sessionId) return;
    paintedRef.current = current.sessionId;
    afterNextFrame(() => {
      if (sessionRef.current !== current) return;
      setPainted(true);
      window.electronAPI?.annotateOverlayPainted?.();
    });
  }, []);

  // The take starts once the window shows. Drawing works whatever happens to it.
  useEffect(() => {
    const current = sessionRef.current;
    if (!painted || !current || takeStartedRef.current === current.sessionId) return;
    takeStartedRef.current = current.sessionId;
    if (voice.streamingOnlyProvider) {
      setNoticeKey("annotate.status.streamingOnly");
      return;
    }
    if (!isAnnotateTakeAllowed()) {
      setNoticeKey("annotate.status.policyRefused");
      return;
    }
    void voice.start().then((result) => {
      if (result === "refused" && sessionRef.current === current) {
        setNoticeKey("annotate.status.dictationActive");
      }
    });
  }, [painted, voice]);

  const cancel = useCallback(() => {
    if (!sessionRef.current) return;
    voiceRef.current.cancel();
    void window.electronAPI?.annotateOverlayCancel?.()?.catch(() => {});
  }, []);

  const finish = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || finishingRef.current || paintedRef.current !== current.sessionId) return;
    finishingRef.current = true;
    setPhase("finishing");
    // A stroke still under the pointer is part of what was drawn.
    const committed = commitStroke(historyRef.current);
    historyRef.current = committed;
    setHistory(committed);

    const take = voiceRef.current;
    if (take.status === "recording" || take.opening) take.stop("submit");
    await waitForIdle();
    if (sessionRef.current !== current) return;

    const bitmap = imageRef.current;
    let png: Uint8Array | null = null;
    if (bitmap) {
      const outputSize = computeOutputSize(current.imagePx);
      const canvas = document.createElement("canvas");
      canvas.width = outputSize.width;
      canvas.height = outputSize.height;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        flattenAnnotation(ctx, {
          image: bitmap,
          strokes: committed.strokes,
          viewSize: viewSizeRef.current,
          outputSize,
        });
        const blob = await canvasToPng(canvas);
        if (blob) png = new Uint8Array(await blob.arrayBuffer());
      }
    }
    if (sessionRef.current !== current) return;
    if (!png) {
      logger.warn("Annotate drawing could not be flattened", {}, "annotate");
      finishingRef.current = false;
      setPhase("drawing");
      return;
    }

    setPhase("delivering");
    let result: AnnotateOverlaySubmitResult | false = false;
    try {
      result =
        (await window.electronAPI?.annotateOverlaySubmit?.({
          sessionId: current.sessionId,
          png,
          transcript: transcriptRef.current,
          deliveryMode: getSettings().annotateDeliveryMode,
        })) ?? false;
    } catch {
      result = false;
    }
    // Main dismisses the window once it delivers; a refusal leaves it open.
    if (result === false && sessionRef.current === current) {
      finishingRef.current = false;
      setPhase("drawing");
    }
  }, [waitForIdle]);

  const handlersRef = useRef({ open, cancel, finish, reset });
  handlersRef.current = { open, cancel, finish, reset };

  useEffect(() => {
    const api = window.electronAPI;
    const disposers = [
      api?.onAnnotateOverlayOpen?.((payload) => void handlersRef.current.open(payload)),
      api?.onAnnotateOverlayHotkey?.((payload) => {
        if (payload?.sessionId && payload.sessionId === sessionRef.current?.sessionId) {
          void handlersRef.current.finish();
        }
      }),
      api?.onAnnotateOverlayDismiss?.(() => {
        voiceRef.current.cancel();
        handlersRef.current.reset();
      }),
      api?.onCancelHotkeyPressed?.(() => handlersRef.current.cancel()),
    ];
    // Registered first, so nothing main sends once it hears this is missed.
    api?.annotateOverlayReady?.();
    return () => disposers.forEach((dispose) => dispose?.());
  }, []);

  useEffect(() => {
    const onResize = () => setViewSize(readViewSize());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => () => imageRef.current?.close?.(), []);

  const drawing = phase === "drawing" && painted;

  const onKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {});
  onKeyDownRef.current = (event: KeyboardEvent) => {
    if (!sessionRef.current || hasOpenPopover()) return;
    // A focused button takes its own Enter and Space.
    const target = event.target as HTMLElement | null;
    if ((event.key === "Enter" || event.key === " ") && target?.closest?.("button")) return;
    const action = resolveAnnotateShortcut(event, getCachedPlatform());
    if (!action) return;
    if (action.type === "cancel") {
      event.preventDefault();
      cancel();
      return;
    }
    if (!drawing) return;
    event.preventDefault();
    switch (action.type) {
      case "done":
        void finish();
        break;
      case "tool":
        setTool(action.tool);
        break;
      case "color":
        setColor(action.color);
        break;
      case "cycleWidth":
        setWidth((current) => nextAnnotateWidth(current));
        break;
      case "undo":
        setHistory((current) => undo(current));
        break;
      case "redo":
        setHistory((current) => redo(current));
        break;
      case "clear":
        setHistory((current) => clearStrokes(current));
        break;
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => onKeyDownRef.current(event);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const style = useMemo(() => ({ tool, color, width }), [tool, color, width]);
  const handleStrokeStart = useCallback(
    (point: AnnotatePoint) => setHistory((current) => beginStroke(current, style, point)),
    [style]
  );
  const handleStrokeMove = useCallback(
    (points: AnnotatePoint[]) =>
      setHistory((current) => points.reduce((next, point) => extendStroke(next, point), current)),
    []
  );
  const handleStrokeEnd = useCallback(() => setHistory((current) => commitStroke(current)), []);
  const handleStrokeCancel = useCallback(() => setHistory((current) => cancelStroke(current)), []);

  const hotkeyLabel = useMemo(() => {
    const first = parseHotkeyList(annotateKey)[0];
    return first ? formatHotkeyLabel(first) : "";
  }, [annotateKey]);

  let voicePhase: AnnotateVoicePhase = "off";
  if (voice.status === "recording" || voice.opening) voicePhase = "listening";
  else if (voice.status === "transcribing") voicePhase = "transcribing";
  else if (phase === "delivering") voicePhase = "delivering";

  return (
    <div className="annotate-overlay">
      {session && (
        <AnnotateCanvas
          image={image}
          imagePx={session.imagePx}
          viewSize={viewSize}
          history={history}
          disabled={!drawing}
          onImageDrawn={handleImageDrawn}
          onStrokeStart={handleStrokeStart}
          onStrokeMove={handleStrokeMove}
          onStrokeEnd={handleStrokeEnd}
          onStrokeCancel={handleStrokeCancel}
        />
      )}
      {session && image && (
        <>
          <AnnotateToolbar
            tool={tool}
            color={color}
            width={width}
            canUndo={canUndo(history)}
            canRedo={canRedo(history)}
            canClear={history.strokes.length > 0}
            disabled={!drawing}
            hotkeyLabel={hotkeyLabel}
            onTool={setTool}
            onColor={setColor}
            onWidth={setWidth}
            onUndo={() => setHistory((current) => undo(current))}
            onRedo={() => setHistory((current) => redo(current))}
            onClear={() => setHistory((current) => clearStrokes(current))}
            onCancel={cancel}
            onDone={() => void finish()}
          />
          <AnnotateStatus
            phase={voicePhase}
            elapsed={voice.elapsed}
            readLevel={voice.readLevel}
            noticeKey={noticeKey}
          />
        </>
      )}
    </div>
  );
}
