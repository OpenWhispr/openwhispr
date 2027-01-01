import { KEYBOARD_TONES, isToneApplicable } from '@/lib/keyboardTone';

describe('keyboardTone', () => {
  it('lists the five tones with default first', () => {
    expect(KEYBOARD_TONES.map((tone) => tone.value)).toEqual([
      'default',
      'formal',
      'casual',
      'very_casual',
      'excited',
    ]);
  });

  it('is applicable for Cloud and BYOK cleanup with cleanup enabled', () => {
    expect(isToneApplicable('openwhispr', true)).toBe(true);
    expect(isToneApplicable('openwhispr', undefined)).toBe(true);
    expect(isToneApplicable('openwhispr', false)).toBe(false);
    expect(isToneApplicable('providers', true)).toBe(true);
    expect(isToneApplicable('providers', undefined)).toBe(true);
    expect(isToneApplicable('providers', false)).toBe(false);
  });

  it('is not applicable for On-Device or missing cleanup routes', () => {
    expect(isToneApplicable('local', true)).toBe(false);
    expect(isToneApplicable('local', undefined)).toBe(false);
    expect(isToneApplicable(null, true)).toBe(false);
    expect(isToneApplicable(undefined, true)).toBe(false);
  });
});
