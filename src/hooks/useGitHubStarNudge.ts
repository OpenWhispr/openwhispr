import { useCallback, useEffect, useState } from "react";
import { githubStarNudge, type GitHubStarNudge } from "../lib/githubStarNudge";
import { subscribeToAnalyticsRefresh } from "../services/AnalyticsService";
import { useSettingsStore } from "../stores/settingsStore";

const DONE_KEY = "githubStarNudgeDone";

export function useGitHubStarNudge(): {
  nudge: GitHubStarNudge | null;
  finish: () => void;
} {
  const localDictation = useSettingsStore((s) => s.transcriptionMode === "local");
  const [done, setDone] = useState(() => localStorage.getItem(DONE_KEY) === "true");
  const [dictations, setDictations] = useState(0);
  const pending = !done;

  useEffect(() => {
    if (!pending || !window.electronAPI?.getAnalyticsSummary) return;
    return subscribeToAnalyticsRefresh(async () => {
      const summary = await window.electronAPI.getAnalyticsSummary();
      setDictations(summary.totalDictations);
    });
  }, [pending]);

  const finish = useCallback(() => {
    localStorage.setItem(DONE_KEY, "true");
    setDone(true);
  }, []);

  return { nudge: pending ? githubStarNudge(dictations, localDictation) : null, finish };
}
