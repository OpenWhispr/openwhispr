import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceLine } from "../types/people";

export type LineAudioStatus = "loading" | "ready" | "playing" | "unavailable";

export interface LineAudioSource {
  load: () => Promise<{ mimeType?: string; data?: Uint8Array } | null>;
  key: string;
}

export function lineAudioSource(
  noteId: number | undefined,
  line: VoiceLine | null,
  nextLine: VoiceLine | null
): LineAudioSource | null {
  if (noteId == null || !line || !Number.isFinite(line.timestamp)) return null;
  return {
    key: `${noteId}|${line.source}|${line.timestamp}|${line.recordingId ?? ""}`,
    load: async () => {
      const result = await window.electronAPI?.getMeetingRecordingLineAudio?.(
        noteId,
        line,
        nextLine
      );
      return result?.success ? result : null;
    },
  };
}

export function clipAudioSource(clipId: number): LineAudioSource {
  return {
    key: `clip|${clipId}`,
    load: async () => {
      const result = await window.electronAPI?.peopleClipAudio?.(clipId);
      return result?.success ? result : null;
    },
  };
}

export function useLineAudio(
  source: LineAudioSource | null,
  { autoPlay = false, lazy = false }: { autoPlay?: boolean; lazy?: boolean } = {}
) {
  const [status, setStatus] = useState<LineAudioStatus>(
    source ? (lazy ? "ready" : "loading") : "unavailable"
  );
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [requested, setRequested] = useState(!lazy);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const sourceKey = source?.key ?? null;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const playOnLoad = autoPlay || lazy;

  useEffect(() => {
    setRequested(!lazy);
  }, [sourceKey, lazy]);

  useEffect(() => {
    let cancelled = false;
    setCurrentMs(0);
    setDurationMs(0);
    const current = sourceRef.current;
    if (!current) {
      setStatus("unavailable");
      return;
    }
    if (!requested) {
      setStatus("ready");
      return;
    }
    setStatus("loading");
    current
      .load()
      .then((result) => {
        if (cancelled) return;
        if (!result?.data || result.data.length === 0) {
          setStatus("unavailable");
          return;
        }
        const blob = new Blob([result.data as BlobPart], {
          type: result.mimeType || "audio/wav",
        });
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;
        audio.addEventListener("loadedmetadata", () => {
          if (Number.isFinite(audio.duration)) setDurationMs(audio.duration * 1000);
        });
        audio.addEventListener("timeupdate", () => setCurrentMs(audio.currentTime * 1000));
        audio.addEventListener("play", () => setStatus("playing"));
        audio.addEventListener("pause", () => setStatus("ready"));
        audio.addEventListener("ended", () => {
          setStatus("ready");
          setCurrentMs(0);
        });
        setStatus("ready");
        if (playOnLoad) void audio.play().catch(() => setStatus("ready"));
      })
      .catch(() => {
        if (!cancelled) setStatus("unavailable");
      });
    return () => {
      cancelled = true;
      audioRef.current?.pause();
      audioRef.current = null;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    };
  }, [sourceKey, requested, playOnLoad]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) {
      setRequested(true);
      return;
    }
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      void audio.play().catch(() => setStatus("ready"));
    } else {
      audio.pause();
    }
  }, []);

  const seek = useCallback((fraction: number) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration)) return;
    audio.currentTime = Math.max(0, Math.min(1, fraction)) * audio.duration;
    setCurrentMs(audio.currentTime * 1000);
  }, []);

  return { status, currentMs, durationMs, toggle, seek };
}

export function formatClock(ms: number) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
