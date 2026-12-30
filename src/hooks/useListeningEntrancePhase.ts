import { useLayoutEffect, useState } from "react";
import { getListeningEntranceTimeline } from "../helpers/voicePillPresentation";

export type ListeningEntrancePhase = "idle" | "thinking" | "expanding" | "waveform";

/**
 * Drives the recording pill's entrance choreography (thinking → expanding →
 * waveform).
 */
export function useListeningEntrancePhase(isRecording: boolean): ListeningEntrancePhase {
  const [phase, setPhase] = useState<ListeningEntrancePhase>("idle");

  useLayoutEffect(() => {
    if (!isRecording) {
      setPhase("idle");
      return undefined;
    }

    setPhase("thinking");
    const timeline = getListeningEntranceTimeline();
    const expansionTimer = setTimeout(() => setPhase("expanding"), timeline.expandAtMs);
    const waveformTimer = setTimeout(() => setPhase("waveform"), timeline.waveformAtMs);
    return () => {
      clearTimeout(expansionTimer);
      clearTimeout(waveformTimer);
    };
  }, [isRecording]);

  return phase;
}
