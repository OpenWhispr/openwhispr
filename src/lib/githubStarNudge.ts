const LOCAL_STAR_NUDGE_DICTATIONS = 10;
const STAR_NUDGE_DICTATIONS = 50;

export type GitHubStarNudge = "local" | "general";

/** Asked once real value is clear: sooner for local dictation, which runs on our open-source code alone. */
export function githubStarNudge(
  dictations: number,
  localDictation: boolean
): GitHubStarNudge | null {
  if (localDictation && dictations >= LOCAL_STAR_NUDGE_DICTATIONS) return "local";
  return dictations >= STAR_NUDGE_DICTATIONS ? "general" : null;
}
