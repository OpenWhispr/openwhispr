import type { UsageInfo } from '@/data/remote/usageApi';
import type { ProcessingMode, Transcript, UserConfig } from '@/types';

const USAGE_WARN_RATIO = 0.8;

export const LOCAL_STAR_NUDGE_DICTATIONS = 10;
export const STAR_NUDGE_DICTATIONS = 50;

export type GitHubStarNudge = 'local' | 'general';

export function countCompletedDictations(transcripts: readonly Transcript[]): number {
  let count = 0;
  for (const transcript of transcripts) {
    if (transcript.status === 'failed' || transcript.requestContext === 'file') continue;
    const text = (transcript.originalText || transcript.text || '').trim();
    if (text.length > 0) count += 1;
  }
  return count;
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
  hidden?: boolean;
}

function isUsageNearLimit(usage: UsageInfo | null): boolean {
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
  hidden = false,
}: GitHubStarNudgeInput): GitHubStarNudge | null {
  if (hidden || !config || config.githubStarNudgeDismissedAt) return null;
  if (activeMode === 'cloud' && isUsageNearLimit(usage)) return null;
  return githubStarNudge(countCompletedDictations(transcripts), activeMode === 'private');
}
