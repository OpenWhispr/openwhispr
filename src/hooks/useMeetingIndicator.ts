import { useCallback, useEffect, useRef, useState } from "react";
import type { MeetingIndicatorState } from "../types/electron";

const NO_MEETING: MeetingIndicatorState = { active: false, generation: 0, micMuted: false };

/**
 * The meeting recording as main publishes it to the floating pill. The level
 * lives in a ref the waveform polls each frame, so ~20 updates a second never
 * re-render the pill.
 */
export function useMeetingIndicator(): MeetingIndicatorState & { getLevel: () => number | null } {
  const [state, setState] = useState<MeetingIndicatorState>(NO_MEETING);
  const levelRef = useRef<number | null>(null);

  useEffect(() => {
    const api = window.electronAPI;
    let disposed = false;
    // Main may publish a change while the initial read is in flight; the
    // change is newer, so the read must not overwrite it.
    let changed = false;
    const apply = (next: MeetingIndicatorState) => {
      if (disposed) return;
      if (!next.active) levelRef.current = null;
      setState(next);
    };
    const unsubscribeChanged = api?.onMeetingIndicatorChanged?.((next) => {
      changed = true;
      apply(next);
    });
    const unsubscribeLevel = api?.onMeetingIndicatorLevel?.((level) => {
      levelRef.current = level;
    });
    api
      ?.getMeetingIndicatorState?.()
      .then((initial) => {
        if (!changed && initial) apply(initial);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribeChanged?.();
      unsubscribeLevel?.();
    };
  }, []);

  const getLevel = useCallback(() => levelRef.current, []);
  return { ...state, getLevel };
}
