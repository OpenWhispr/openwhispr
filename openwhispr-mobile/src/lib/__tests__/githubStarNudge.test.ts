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
  wordsUsed: 1600,
  wordsRemaining: 400,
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

  it('counts only completed non-file transcripts with text, falling back past whitespace originalText', () => {
    const list: Transcript[] = [
      makeTranscript({ id: '1', text: 'valid' }),
      makeTranscript({ id: '2', text: '', originalText: 'raw dictation' }),
      makeTranscript({ id: '3', text: 'cleaned text', originalText: '   ' }),
      makeTranscript({ id: '4', text: 'failed', status: 'failed' }),
      makeTranscript({ id: '5', text: 'uploaded file', requestContext: 'file' }),
      makeTranscript({ id: '6', text: '   ' }),
    ];

    expect(countCompletedDictations(list)).toBe(3);
  });

  it('waits for usage on signed-in Cloud and suppresses at the 80% warning boundary', () => {
    const fifty = makeTranscripts(50);

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: null,
        isSignedIn: true,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: { ...nearLimitUsage, wordsUsed: 1599, wordsRemaining: 401 },
        isSignedIn: true,
      }),
    ).toBe('general');

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: nearLimitUsage,
        isSignedIn: true,
      }),
    ).toBeNull();

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: { ...nearLimitUsage, limit: 0 },
        isSignedIn: true,
      }),
    ).toBe('general');
  });

  it('hides when dismissed, hidden, or missing config, and stays eligible in private/providers modes', () => {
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
        transcripts: makeTranscripts(10),
        activeMode: 'private',
        config: baseConfig,
        usage: nearLimitUsage,
        isSignedIn: true,
      }),
    ).toBe('local');

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'providers',
        config: baseConfig,
        usage: nearLimitUsage,
        isSignedIn: true,
      }),
    ).toBe('general');

    expect(
      selectGitHubStarNudge({
        transcripts: fifty,
        activeMode: 'cloud',
        config: baseConfig,
        usage: { ...nearLimitUsage, isSubscribed: true },
        isSignedIn: true,
      }),
    ).toBe('general');
  });
});
