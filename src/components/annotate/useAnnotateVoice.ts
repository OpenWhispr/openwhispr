import { useCallback, useEffect, useRef, useState } from "react";
import { useVoiceDraft } from "../chat/useVoiceDraft";
import { playStartCue, playStopCue } from "../../utils/dictationCues";
import { getSettings } from "../../stores/settingsStore";
import { expandSnippetsWithRuntimeContext } from "../../utils/snippetRuntimeContext";

export interface AnnotateVoiceResult {
  text: string;
  error: string | null;
}

/**
 * Voice capture for the full-screen Annotate overlay: wraps useVoiceDraft with
 * main-process mic ownership reporting and a guaranteed-settling stopAndCollect()
 * so submit can never hang on empty takes, aborts, or transcription errors.
 */
export function useAnnotateVoice() {
  const [opening, setOpening] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const attemptRef = useRef<{ id: string; abandoned: boolean } | null>(null);
  const openingRef = useRef(false);
  const captureEndedRef = useRef(true);
  const pendingResolveRef = useRef<((result: AnnotateVoiceResult) => void) | null>(null);

  const settlePending = useCallback((result: AnnotateVoiceResult) => {
    const resolve = pendingResolveRef.current;
    pendingResolveRef.current = null;
    resolve?.(result);
  }, []);

  const report = useCallback((state: "idle" | "recording" | "transcribing") => {
    const attempt = attemptRef.current;
    if (!attempt) return;
    if (state === "idle") attemptRef.current = null;
    void window.electronAPI?.annotateWindowSetVoiceState?.(state, attempt.id).catch(() => {});
  }, []);

  const voice = useVoiceDraft({
    onTranscript: (text) => {
      void expandSnippetsWithRuntimeContext(text, getSettings().snippets, getSettings().uiLanguage)
        .then((expanded) => settlePending({ text: expanded.trim(), error: null }))
        .catch(() => settlePending({ text: text.trim(), error: null }));
    },
    onEmpty: () => settlePending({ text: "", error: null }),
    onError: (msg) => {
      setErrorMessage(msg);
      settlePending({ text: "", error: msg });
    },
    onMicError: (msg) => {
      setErrorMessage(msg);
      settlePending({ text: "", error: msg });
    },
    onCaptureEnd: () => {
      captureEndedRef.current = true;
      if (attemptRef.current?.abandoned) report("idle");
    },
  });

  const {
    status,
    elapsed,
    start: startTake,
    stop: stopTake,
    cancel: cancelTake,
    streamingOnlyProvider,
  } = voice;

  useEffect(() => {
    if (!openingRef.current) report(status);
    // Safety net: if the draft transitions back to idle (e.g. auth boundary
    // cancel or aborted take) while submit is awaiting, never leave it hanging.
    if (status === "idle" && !openingRef.current && pendingResolveRef.current) {
      settlePending({ text: "", error: null });
    }
  }, [status, opening, report, settlePending]);

  const cancel = useCallback(() => {
    if (attemptRef.current) attemptRef.current.abandoned = true;
    settlePending({ text: "", error: null });
    cancelTake();
    if (!openingRef.current && captureEndedRef.current) report("idle");
  }, [cancelTake, report, settlePending]);

  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => () => cancelRef.current(), []);

  const start = useCallback(async (): Promise<boolean> => {
    if (streamingOnlyProvider) return false;
    if (attemptRef.current || openingRef.current || status !== "idle") return false;
    setErrorMessage(null);
    const attempt = { id: crypto.randomUUID(), abandoned: false };
    attemptRef.current = attempt;
    openingRef.current = true;
    setOpening(true);
    let started = false;
    try {
      const admitted = await window.electronAPI?.annotateWindowSetVoiceState?.(
        "recording",
        attempt.id
      );
      if (admitted !== true || attempt.abandoned) return false;
      captureEndedRef.current = false;
      started = await startTake();
      if (!started || attempt.abandoned) {
        if (started) cancelTake();
        return false;
      }
      void playStartCue();
      return true;
    } catch {
      return false;
    } finally {
      openingRef.current = false;
      setOpening(false);
      if (!started && attemptRef.current === attempt) report("idle");
    }
  }, [cancelTake, report, startTake, status, streamingOnlyProvider]);

  const toggleMute = useCallback(() => {
    if (streamingOnlyProvider) return;
    if (status === "recording" || openingRef.current) {
      cancel();
      return;
    }
    if (status === "idle") {
      void start();
    }
  }, [cancel, start, status, streamingOnlyProvider]);

  const stopAndCollect = useCallback((): Promise<AnnotateVoiceResult> => {
    if (openingRef.current) {
      if (attemptRef.current) attemptRef.current.abandoned = true;
      cancelTake();
      return Promise.resolve({ text: "", error: null });
    }
    if (status !== "recording") {
      return Promise.resolve({ text: "", error: null });
    }
    return new Promise((resolve) => {
      pendingResolveRef.current = resolve;
      void playStopCue();
      stopTake();
    });
  }, [cancelTake, status, stopTake]);

  const clearError = useCallback(() => setErrorMessage(null), []);

  return {
    status,
    elapsed,
    opening,
    errorMessage,
    clearError,
    readLevel: voice.readLevel,
    streamingOnlyProvider,
    start,
    stopAndCollect,
    cancel,
    toggleMute,
  };
}
