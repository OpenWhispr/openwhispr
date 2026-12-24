import { LocalReasoningError } from '../localReasoning';
import { createApiRetryStrategy, withRetry } from '../retry';

it('does not retry an error marked final, even without an HTTP status', () => {
  const { shouldRetry } = createApiRetryStrategy();
  expect(shouldRetry?.(Object.assign(new Error('route refused'), { retryable: false }))).toBe(
    false,
  );
  expect(shouldRetry?.(new Error('network down'))).toBe(true);
});

it('does not retry an On-Device failure, which carries no HTTP status', () => {
  const { shouldRetry } = createApiRetryStrategy();
  expect(shouldRetry?.(new LocalReasoningError('APPLE_LLM_RATE_LIMITED', 'busy'))).toBe(false);
});

it("waits out each backoff through the caller's wait, with the growing nominal delay", async () => {
  const waits: number[] = [];
  let attempts = 0;
  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 4) throw new Error('not yet');
      return 'done';
    },
    {
      initialDelay: 1000,
      maxDelay: 3000,
      wait: async (delayMs) => {
        waits.push(delayMs);
      },
    },
  );
  expect(result).toBe('done');
  expect(waits).toEqual([1000, 2000, 3000]);
});

it('waits on a timer by default', async () => {
  jest.useFakeTimers();
  try {
    let attempts = 0;
    const pending = withRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('once');
        return attempts;
      },
      { initialDelay: 1000 },
    );
    await jest.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(2);
  } finally {
    jest.useRealTimers();
  }
});
