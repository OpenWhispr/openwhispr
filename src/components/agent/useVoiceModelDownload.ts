import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isCancellation } from "../../hooks/useModelDownload";

export interface VoiceModelDownloadState {
  download: { percent: number } | null;
  failed: boolean;
  start: (missingBytes: number) => void;
  cancel: () => void;
}

/**
 * Owns voice-model download progress above the modal/compact card switch so
 * minimizing preserves progress while leaving, Esc, or closing cancels cleanly.
 */
export function useVoiceModelDownload({
  onReady,
}: {
  onReady: () => void;
}): VoiceModelDownloadState {
  const [download, setDownload] = useState<{ percent: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const downloadingRef = useRef(false);
  const missingBytesRef = useRef(0);
  const generationRef = useRef(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  // Each model reports its own bytes; the card shows them all as one download.
  const bytesByModel = useRef(new Map<string, number>());
  const downloading = download !== null;

  useEffect(() => {
    if (!downloading) return undefined;
    bytesByModel.current.clear();
    return window.electronAPI?.voiceConversation?.onDownloadProgress(
      ({ model, downloadedBytes, totalBytes }) => {
        bytesByModel.current.set(model, downloadedBytes);
        const done = [...bytesByModel.current.values()].reduce((sum, bytes) => sum + bytes, 0);
        const total = missingBytesRef.current || totalBytes;
        if (total > 0) setDownload({ percent: Math.min(99, Math.round((done / total) * 100)) });
      }
    );
  }, [downloading]);

  const cancel = useCallback(() => {
    generationRef.current += 1;
    const wasDownloading = downloadingRef.current;
    downloadingRef.current = false;
    setDownload(null);
    setFailed(false);
    if (wasDownloading) {
      void window.electronAPI?.voiceConversation?.cancelModelDownload().catch(() => {});
    }
  }, []);

  const start = useCallback((missingBytes: number) => {
    const generation = ++generationRef.current;
    missingBytesRef.current = missingBytes;
    downloadingRef.current = true;
    setFailed(false);
    setDownload({ percent: 0 });
    void window.electronAPI?.voiceConversation
      ?.downloadModels()
      .then((status) => {
        if (generation !== generationRef.current) return;
        downloadingRef.current = false;
        setDownload(null);
        if (status.ready) onReadyRef.current();
        else setFailed(true);
      })
      .catch((error: Error) => {
        if (generation !== generationRef.current) return;
        downloadingRef.current = false;
        setDownload(null);
        setFailed(!isCancellation(error?.message));
      });
  }, []);

  return useMemo(() => ({ download, failed, start, cancel }), [cancel, download, failed, start]);
}
