import {
  assertPlausibleCleanupOutput,
  assertValidCleanupOutput,
  CleanupOutputInvalidError,
  hasSpokenContent,
} from '../cleanupOutput';

describe('cleanupOutput', () => {
  it('marks CleanupOutputInvalidError as non-retryable', () => {
    const err = new CleanupOutputInvalidError('empty', 'empty_output');
    expect(err.code).toBe('CLEANUP_OUTPUT_INVALID');
    expect(err.retryable).toBe(false);
    expect(err.reason).toBe('empty_output');
  });

  it('handles unpunctuated CJK raw ASR to punctuated output when Intl.Segmenter is unavailable (Hermes fallback)', () => {
    const originalSegmenter = Intl.Segmenter;
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true });
    try {
      const raw = '今天天气非常好我们上午先开产品评审会下午再和设计团队讨论新功能晚上一起吃晚饭吧';
      const cleaned =
        '今天天气非常好。我们上午先开产品评审会，下午再和设计团队讨论新功能，晚上一起吃晚饭吧！';
      expect(() => assertPlausibleCleanupOutput(raw, cleaned)).not.toThrow();
      expect(() => assertValidCleanupOutput(raw, cleaned)).not.toThrow();

      // Genuine runaway output in Chinese without Intl.Segmenter is still caught.
      const runaway = `${cleaned}${cleaned}`;
      expect(() => assertPlausibleCleanupOutput(raw, runaway)).toThrow(CleanupOutputInvalidError);
    } finally {
      Object.defineProperty(Intl, 'Segmenter', { value: originalSegmenter, configurable: true });
    }
  });

  it('distinguishes meaningful spoken content from filler words', () => {
    expect(hasSpokenContent('Thanks!')).toBe(true);
    expect(hasSpokenContent('你好')).toBe(true);
    expect(hasSpokenContent('um uh okay')).toBe(false);
    expect(hasSpokenContent('   ')).toBe(false);
  });
});
