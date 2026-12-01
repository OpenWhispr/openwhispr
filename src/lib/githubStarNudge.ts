import type { UpsellDecision } from "./upsell";

export const LOCAL_STAR_NUDGE_DICTATIONS = 10;
export const STAR_NUDGE_DICTATIONS = 50;

export type GitHubStarNudge = "local" | "general";

/** Asked once real value is clear: sooner for local dictation, which runs on our open-source code alone. */
export function githubStarNudge(
  dictations: number,
  localDictation: boolean
): GitHubStarNudge | null {
  if (localDictation && dictations >= LOCAL_STAR_NUDGE_DICTATIONS) return "local";
  return dictations >= STAR_NUDGE_DICTATIONS ? "general" : null;
}

export interface SidebarCardsInput {
  nudge: GitHubStarNudge | null;
  upsell: UpsellDecision;
  upgradeDismissed: boolean;
  limitReached: boolean;
}

/**
 * The sidebar shows at most one card. The limit banner always wins; a local dictation
 * user sees the star card in place of the Pro pitch; anyone else only once the Pro pitch
 * is settled and not shown.
 */
export function sidebarCards({
  nudge,
  upsell,
  upgradeDismissed,
  limitReached,
}: SidebarCardsInput): {
  star: boolean;
  upgrade: boolean;
} {
  const upgradeWanted = upsell === "show" && !upgradeDismissed && !limitReached;
  const star =
    !limitReached &&
    (nudge === "local" || (nudge === "general" && upsell !== "unknown" && !upgradeWanted));
  return { star, upgrade: upgradeWanted && !star };
}
