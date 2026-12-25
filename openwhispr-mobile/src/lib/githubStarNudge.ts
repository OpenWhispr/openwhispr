import type { UsageInfo } from '@/data/remote/usageApi';
import type { ProcessingMode, Transcript, UserConfig } from '@/types';

const USAGE_WARN_RATIO = 0.8;

export const LOCAL_STAR_NUDGE_DICTATIONS = 10;
export const STAR_NUDGE_DICTATIONS = 50;

export type GitHubStarNudge = 'local' | 'general';

export function isCompletedDictation(transcript: Transcript): boolean {
  if (transcript.status === 'failed' || transcript.requestContext === 'file') return false;
  return Boolean(transcript.originalText?.trim() || transcript.text?.trim());
}

export function countCompletedDictations(transcripts: readonly Transcript[]): number {
  return transcripts.filter(isCompletedDictation).length;
}

/** Asked once real value is clear: sooner for local dictation, which runs on our open-source code alone. */
export function githubStarNudge(
  dictations: number,
  localDictation: boolean,
): GitHubStarNudge | null {
  if (localDictation && dictations >= LOCAL_STAR_NUDGE_DICTATIONS) return 'local';
  return dictations >= STAR_NUDGE_DICTATIONS ? 'general' : null;
}

export interface GitHubStarNudgeInput {
  transcripts: readonly Transcript[];
  activeMode: ProcessingMode;
  config: UserConfig | null;
  usage: UsageInfo | null;
  isSignedIn?: boolean;
  hidden?: boolean;
}

export function isUsageNearLimit(usage: UsageInfo | null): boolean {
  if (!usage || usage.isSubscribed || usage.limit <= 0 || !Number.isFinite(usage.limit)) {
    return false;
  }
  return Math.max(usage.wordsUsed, 0) / usage.limit >= USAGE_WARN_RATIO;
}

export function selectGitHubStarNudge({
  transcripts,
  activeMode,
  config,
  usage,
  isSignedIn = false,
  hidden = false,
}: GitHubStarNudgeInput): GitHubStarNudge | null {
  if (hidden || !config || config.githubStarNudgeDismissedAt) return null;
  if (activeMode === 'cloud') {
    // Wait for usage to settle for signed-in Cloud users so the star card never flashes before a limit warning.
    if (isSignedIn && !usage) return null;
    if (isUsageNearLimit(usage)) return null;
  }
  return githubStarNudge(countCompletedDictations(transcripts), activeMode === 'private');
}
