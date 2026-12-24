import type { UsageInfo } from '@/data/remote/usageApi';
import {
  countCompletedDictations,
  githubStarNudge,
  selectGitHubStarNudge,
} from '@/lib/githubStarNudge';
import type { Transcript, UserConfig } from '@/types';

function makeTranscript(overrides: Partial<Transcript> = {}): Transcript {
  return {
    id: 't-1',
    text: 'hello world',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: 'cloud',
    ...overrides,
  };
}

function makeTranscripts(count: number): Transcript[] {
  return Array.from({ length: count }, (_, index) => makeTranscript({ id: `t-${index}` }));
}

const baseConfig: UserConfig = { defaultMode: 'cloud' };

const nearLimitUsage: UsageInfo = {
  billingUserId: 'u-1',
  wordsUsed: 1800,
  wordsRemaining: 200,
  limit: 2000,
  plan: 'free',
  status: 'active',
  isSubscribed: false,
  isTrial: false,
  trialDaysLeft: null,
  currentPeriodEnd: null,
  billingInterval: null,
  resetAt: '2026-12-31T00:00:00Z',
};

describe('githubStarNudge', () => {
  it('asks local dictation users after 10 dictations and everyone else after 50', () => {
    expect(githubStarNudge(9, true)).toBeNull();
    expect(githubStarNudge(10, true)).toBe('local');
    expect(githubStarNudge(49, false)).toBeNull();
    expect(githubStarNudge(50, false)).toBe('general');
    expect(githubStarNudge(500, true)).toBe('local');
  });

  it('counts only completed non-file transcripts with text', () => {
    const list: Transcript[] = [
      makeTranscript({ id: '1', text: 'valid' }),
      makeTranscript({ id: '2', text: '', originalText: 'raw dictation' }),
      makeTranscript({ id: '3', text: 'failed', status: 'failed' }),
      makeTranscript({ id: '4', text: 'uploaded file', requestContext: 'file' }),
      makeTranscript({ id: '5', text: '   ' }),
    ];

    expect(countCompletedDictations(list)).toBe(2);
  });

  it('hides the nudge when dismissed, hidden, missing config, or cloud limit banner is showing', () => {
    const fifty = makeTranscripts(50);

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: null,
        usage: null,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: { ...baseConfig, githubStarNudgeDismissedAt: '2026-12-24T00:00:00Z' },
        usage: null,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: null,
        hidden: true,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: nearLimitUsage,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: makeTranscripts(10),
        activeMode: 'private',
        config: baseConfig,
        usage: nearLimitUsage,
      }),
    ).toBe('local');

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: { ...nearLimitUsage, isSubscribed: true },
      }),
    ).toBe('general');
  });
});
