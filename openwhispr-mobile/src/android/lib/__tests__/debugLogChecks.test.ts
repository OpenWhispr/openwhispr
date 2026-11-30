import { cleanupChecks, countWordHits } from '@/android/lib/debugLogChecks';

describe('dictionary hits', () => {
  it('counts whole words, ignoring case and repeats', () => {
    const words = ['Zylophrax', 'Priya', 'Kubernetes', 'priya'];
    expect(countWordHits('remind priya the zylophrax launch moved', words)).toBe(2);
  });

  it('does not count a word inside another word', () => {
    expect(countWordHits('the cart was full', ['art'])).toBe(0);
    expect(countWordHits('art, then more art.', ['art'])).toBe(1);
  });

  it('matches scripts written without spaces inside the text', () => {
    expect(countWordHits('明天和张伟开会', ['张伟'])).toBe(1);
  });

  it('is zero with nothing to count', () => {
    expect(countWordHits('', ['a'])).toBe(0);
    expect(countWordHits('text', [])).toBe(0);
  });
});

describe('cleanup checks', () => {
  const instructions =
    'You are a transcription cleanup assistant. Remove filler words and fix grammar without changing the meaning.\n\nReply in English.';

  it('passes an ordinary cleanup', () => {
    expect(cleanupChecks('um so we ship friday', 'So we ship Friday.', instructions)).toEqual({
      ratio: 0.9,
      too_long: false,
      echo: false,
    });
  });

  it('flags a reply far longer than its input', () => {
    const checks = cleanupChecks('ship friday', 'Ship Friday. '.repeat(20), instructions);
    expect(checks.too_long).toBe(true);
    expect(checks.ratio).toBeGreaterThan(2);
  });

  it('flags a reply that repeats the instructions', () => {
    const checks = cleanupChecks(
      'ship friday',
      'Remove filler words and fix grammar without changing the meaning. Ship Friday.',
      instructions,
    );
    expect(checks).toMatchObject({ echo: true, echo_kind: 'prompt_sentence' });
  });

  it('flags a reply that talks about the text', () => {
    expect(cleanupChecks('ship friday', "Here's the cleaned text: Ship Friday.")).toMatchObject({
      echo: true,
      echo_kind: 'lead_in',
    });
  });

  it('does not flag a dictation that itself starts like a reply', () => {
    expect(cleanupChecks('sure I will be there', 'Sure, I will be there.').echo).toBe(false);
  });
});
