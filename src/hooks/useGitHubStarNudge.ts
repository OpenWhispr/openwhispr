import { useCallback, useEffect, useState } from "react";
import { githubStarNudge, type GitHubStarNudge } from "../lib/githubStarNudge";
import { subscribeToAnalyticsRefresh } from "../services/AnalyticsService";
import { usePolicyStore } from "../stores/policyStore";
import { useSettingsStore } from "../stores/settingsStore";

const DONE_KEY = "githubStarNudgeDone";

/**
 * The one-time sidebar star card. Starring or dismissing it ends it for good. Only once policy
 * says unmanaged: a workspace verdict lands after the window opens and must not lose a race.
 */
export function useGitHubStarNudge(isSignedIn: boolean): {
  nudge: GitHubStarNudge | null;
  finish: () => void;
} {
  const unmanaged = usePolicyStore(
    (s) => s.status === "unmanaged" || (s.status === "idle" && !isSignedIn)
  );
  const localDictation = useSettingsStore((s) => s.transcriptionMode === "local");
  const [done, setDone] = useState(() => localStorage.getItem(DONE_KEY) === "true");
  const [dictations, setDictations] = useState(0);
  const pending = !done && unmanaged;

  useEffect(() => {
    if (!pending || !window.electronAPI?.getAnalyticsSummary) return;
    return subscribeToAnalyticsRefresh(async () => {
      const summary = await window.electronAPI.getAnalyticsSummary();
      setDictations(summary.totalDictations);
    }, false);
  }, [pending]);

  const finish = useCallback(() => {
    localStorage.setItem(DONE_KEY, "true");
    setDone(true);
  }, []);

  return { nudge: pending ? githubStarNudge(dictations, localDictation) : null, finish };
}
