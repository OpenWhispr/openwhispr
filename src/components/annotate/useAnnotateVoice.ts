import { useCallback, useEffect, useRef, useState } from "react";
import { useVoiceDraft } from "../chat/useVoiceDraft";
import { playStartCue, playStopCue } from "../../utils/dictationCues";
import { finalizeAnnotateTranscript } from "./annotateTranscriptCleanup";

export type AnnotateVoiceErrorKey =
  "agentWindow.notices.transcriptionFailed" | "agentWindow.notices.micUnavailable";

export interface AnnotateVoiceResult {
  text: string;
  error: AnnotateVoiceErrorKey | null;
}

const EMPTY_TAKE: AnnotateVoiceResult = { text: "", error: null };

/**
 * Voice capture for the full-screen Annotate overlay: wraps useVoiceDraft with
 * main-process mic ownership reporting and a guaranteed-settling stopAndCollect()
 * so submit can never hang on empty takes, aborts, or transcription errors.
 * Muting ends the take and keeps its transcript; submit joins every take.
 */
export function useAnnotateVoice() {
  const [opening, setOpening] = useState(false);
  const [errorKey, setErrorKey] = useState<AnnotateVoiceErrorKey | null>(null);
  // Unmute (or reopen) was pressed while a previous take/teardown was still settling.
  const [resumeQueued, setResumeQueued] = useState(false);
  const [teardownTick, setTeardownTick] = useState(0);

  const attemptRef = useRef<{ id: string; abandoned: boolean } | null>(null);
  const openingRef = useRef(false);
  const recordingRef = useRef(false);
  const captureEndedRef = useRef(true);
  const pendingResolveRef = useRef<((result: AnnotateVoiceResult) => void) | null>(null);
  // Takes ended by mute or submit, in the order they were spoken.
  const takesRef = useRef<Promise<AnnotateVoiceResult>[]>([]);
  const textsRef = useRef<string[]>([]);
  const cleanupAbortRef = useRef<AbortController | null>(null);

  const takePending = useCallback(() => {
    const resolve = pendingResolveRef.current;
    pendingResolveRef.current = null;
    return resolve;
  }, []);

  const settlePending = useCallback(
    (result: AnnotateVoiceResult) => takePending()?.(result),
    [takePending]
  );

  const fail = useCallback(
    (error: AnnotateVoiceErrorKey) => {
      setErrorKey(error);
      settlePending({ text: "", error });
    },
    [settlePending]
  );

  const report = useCallback((state: "idle" | "recording" | "transcribing") => {
    const attempt = attemptRef.current;
    if (!attempt || (attempt.abandoned && state !== "idle")) return;
    if (state === "idle") {
      attemptRef.current = null;
      setTeardownTick((n) => n + 1);
    }
    void window.electronAPI?.annotateWindowSetVoiceState?.(state, attempt.id).catch(() => {});
  }, []);

  const voice = useVoiceDraft({
    onTranscript: (text) => {
      // Keep raw text per take; stopAndCollect() runs Dictation Cleanup and
      // post-cleanup snippet expansion once across all spoken takes.
      settlePending({ text: text.trim(), error: null });
    },
    onEmpty: () => settlePending(EMPTY_TAKE),
    // The draft's message can be provider text, so it is never shown.
    onError: () => fail("agentWindow.notices.transcriptionFailed"),
    onMicError: () => fail("agentWindow.notices.micUnavailable"),
    onCaptureEnd: () => {
      recordingRef.current = false;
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
    if (status === "idle" && !openingRef.current) settlePending(EMPTY_TAKE);
  }, [status, opening, report, settlePending]);

  const cancel = useCallback(() => {
    recordingRef.current = false;
    if (attemptRef.current) attemptRef.current.abandoned = true;
    cleanupAbortRef.current?.abort();
    cleanupAbortRef.current = null;
    settlePending(EMPTY_TAKE);
    takesRef.current = [];
    textsRef.current = [];
    setResumeQueued(false);
    cancelTake();
    if (!openingRef.current && captureEndedRef.current) report("idle");
  }, [cancelTake, report, settlePending]);

  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => () => cancelRef.current(), []);

  const start = useCallback(
    async (options?: { queueIfBusy?: boolean }): Promise<boolean> => {
      if (streamingOnlyProvider) return false;
      if (attemptRef.current || openingRef.current || status !== "idle") {
        if (options?.queueIfBusy) setResumeQueued(true);
        return false;
      }
      setErrorKey(null);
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
        recordingRef.current = true;
        void playStartCue();
        return true;
      } catch {
        return false;
      } finally {
        openingRef.current = false;
        setOpening(false);
        if (!started && attemptRef.current === attempt) report("idle");
      }
    },
    [cancelTake, report, startTake, status, streamingOnlyProvider]
  );

  useEffect(() => {
    if (!resumeQueued || status !== "idle" || opening || attemptRef.current) return;
    setResumeQueued(false);
    void start();
  }, [opening, resumeQueued, start, status, teardownTick]);

  // Ends the microphone's turn, keeping what was said: a recording take is
  // sent to transcription, one still opening has heard nothing and is dropped.
  const endTake = useCallback(() => {
    if (openingRef.current) {
      recordingRef.current = false;
      if (attemptRef.current) attemptRef.current.abandoned = true;
      cancelTake();
    } else if ((recordingRef.current || status === "recording") && !pendingResolveRef.current) {
      recordingRef.current = false;
      takesRef.current.push(
        new Promise((resolve) => {
          pendingResolveRef.current = resolve;
        })
      );
      void playStopCue();
      stopTake();
    }
  }, [cancelTake, status, stopTake]);

  const toggleMute = useCallback(() => {
    if (streamingOnlyProvider) return;
    if (status === "transcribing") setResumeQueued((queued) => !queued);
    else if (recordingRef.current || status === "recording" || openingRef.current) endTake();
    else void start({ queueIfBusy: true });
  }, [endTake, start, status, streamingOnlyProvider]);

  // Text collected by an earlier call is kept, so a submit retried after a
  // failed take or a refused send still carries it.
  const stopAndCollect = useCallback(async (): Promise<AnnotateVoiceResult> => {
    setResumeQueued(false);
    cleanupAbortRef.current?.abort();
    const abort = new AbortController();
    cleanupAbortRef.current = abort;
    try {
      endTake();
      const results = await Promise.all(takesRef.current.splice(0));
      if (abort.signal.aborted) return EMPTY_TAKE;
      const newRawTexts = results.map((result) => result.text).filter(Boolean);
      const lastResult = results[results.length - 1];
      if (newRawTexts.length > 0) {
        const processed = await finalizeAnnotateTranscript(newRawTexts.join(" "), {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return EMPTY_TAKE;
        if (processed) {
          textsRef.current.push(processed);
        }
      }
      return {
        text: textsRef.current.join(" "),
        error: lastResult?.error ?? null,
      };
    } finally {
      if (cleanupAbortRef.current === abort) cleanupAbortRef.current = null;
    }
  }, [endTake]);

  const clearError = useCallback(() => setErrorKey(null), []);

  return {
    status,
    elapsed,
    opening,
    resumeQueued,
    errorKey,
    clearError,
    readLevel: voice.readLevel,
    streamingOnlyProvider,
    start,
    stopAndCollect,
    cancel,
    toggleMute,
  };
}
