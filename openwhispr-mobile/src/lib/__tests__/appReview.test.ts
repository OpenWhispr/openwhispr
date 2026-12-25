import {
  isAppReviewAvailable,
  isAppReviewDue,
  requestAppReview,
  wasReviewRequestedRecently,
} from '@/lib/appReview';
import type { Transcript, UserConfig } from '@/types';

jest.mock('expo', () => ({ requireOptionalNativeModule: () => null }));

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 20, 12).getTime();
const config: UserConfig = { defaultMode: 'cloud' };

function dictations(count: number, days: number, overrides: Partial<Transcript> = {}) {
  return Array.from({ length: count }, (_, index): Transcript => {
    const createdAt = NOW - (index % days) * DAY - index * 1000;
    return {
      id: `t-${index}`,
      text: 'hello',
      createdAt,
      updatedAt: createdAt,
      provider: 'cloud',
      requestContext: 'keyboard',
      ...overrides,
    };
  });
}

function due(overrides: Partial<Parameters<typeof isAppReviewDue>[0]> = {}): boolean {
  return isAppReviewDue({
    transcripts: dictations(20, 3),
    config,
    installedAt: NOW - 7 * DAY,
    now: NOW,
    ...overrides,
  });
}

it('does nothing on a build without the native module', async () => {
  await expect(isAppReviewAvailable()).resolves.toBe(false);
  await expect(requestAppReview()).resolves.toBeUndefined();
});

describe('isAppReviewDue', () => {
  it('asks after 7 days, 20 dictations and 3 active days', () => {
    expect(due()).toBe(true);
    expect(due({ installedAt: NOW - 7 * DAY + 1 })).toBe(false);
    expect(due({ transcripts: dictations(19, 3) })).toBe(false);
    expect(due({ transcripts: dictations(20, 2) })).toBe(false);
  });

  it('waits until the config and install date are known', () => {
    expect(due({ config: null })).toBe(false);
    expect(due({ installedAt: null })).toBe(false);
  });

  it('only counts active days within the last 7 days', () => {
    const old = dictations(20, 3).map((item) => ({ ...item, createdAt: item.createdAt - 7 * DAY }));
    expect(due({ transcripts: old })).toBe(false);
  });

  it('ignores uploads and dictations synced from the desktop app', () => {
    expect(due({ transcripts: dictations(20, 3, { requestContext: undefined }) })).toBe(false);
    expect(due({ transcripts: dictations(20, 3, { requestContext: 'file' }) })).toBe(false);
    expect(due({ transcripts: dictations(20, 3, { requestContext: 'recording' }) })).toBe(true);
  });

  it('does not ask right after a failed dictation', () => {
    const failed = dictations(1, 1, { id: 'failed', status: 'failed', createdAt: NOW + 1 });
    expect(due({ transcripts: [...dictations(20, 3), ...failed] })).toBe(false);
  });

  it('asks again only after 120 days', () => {
    const asked = (days: number): UserConfig => ({
      ...config,
      appReviewRequestedAt: new Date(NOW - days * DAY).toISOString(),
    });
    expect(due({ config: asked(119) })).toBe(false);
    expect(due({ config: asked(120) })).toBe(true);
    expect(wasReviewRequestedRecently(asked(6), NOW)).toBe(true);
    expect(wasReviewRequestedRecently(asked(7), NOW)).toBe(false);
    expect(wasReviewRequestedRecently(config, NOW)).toBe(false);
  });
});
