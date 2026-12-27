import { joinTextSegments, splitAtSentenceEnds } from '../splitAtSentenceEnds';

describe('splitAtSentenceEnds', () => {
  it('returns text untouched when within limits or when maxWords <= 0', () => {
    expect(splitAtSentenceEnds('Hello world.', 10)).toEqual(['Hello world.']);
    expect(splitAtSentenceEnds('Hello world.', 0)).toEqual(['Hello world.']);
    expect(splitAtSentenceEnds('Hello world.', -5)).toEqual(['Hello world.']);
  });

  it('splits Western sentences on ., !, ?, … boundaries without regex lookbehind', () => {
    const text = 'One two three. Four five six! Seven eight nine? Ten eleven… Twelve thirteen.';
    expect(splitAtSentenceEnds(text, 6)).toEqual([
      'One two three. Four five six!',
      'Seven eight nine? Ten eleven…',
      'Twelve thirteen.',
    ]);
  });

  it('splits Arabic sentences on ؟ boundaries', () => {
    const text = 'كيف حالك اليوم يا صديقي؟ أنا بخير شكرا لك. هل نلتقي غدا؟';
    expect(splitAtSentenceEnds(text, 6)).toEqual([
      'كيف حالك اليوم يا صديقي؟',
      'أنا بخير شكرا لك.',
      'هل نلتقي غدا؟',
    ]);
  });

  it('splits CJK sentences on 。！？ boundaries without inserting spaces', () => {
    const text = '第一句话非常长。第二句话也很长！第三句话结束？';
    const chunks = splitAtSentenceEnds(text, 8);
    expect(chunks).toEqual(['第一句话非常长。第二句话也很长！', '第三句话结束？']);
  });

  it('splits unspaced CJK and Thai runs cleanly within word and char budgets', () => {
    const cjk = '今天天气很好我们去公园散步吧'.repeat(20); // 280 CJK chars = 140 units
    const cjkChunks = splitAtSentenceEnds(cjk, 50);
    expect(cjkChunks.length).toBeGreaterThan(1);
    for (const chunk of cjkChunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
    }
    expect(joinTextSegments(cjkChunks)).toBe(cjk);

    const thai = 'สวัสดีครับวันนี้สบายดีไหม'.repeat(15);
    const thaiChunks = splitAtSentenceEnds(thai, 50);
    expect(thaiChunks.length).toBeGreaterThan(1);
    expect(joinTextSegments(thaiChunks)).toBe(thai);
  });

  it('joins Latin and Korean with spaces while omitting spaces between CJK characters', () => {
    expect(joinTextSegments(['Hello world.', 'Second sentence.'])).toBe(
      'Hello world. Second sentence.',
    );
    expect(joinTextSegments(['안녕하세요.', '반갑습니다.'])).toBe('안녕하세요. 반갑습니다.');
    expect(joinTextSegments(['第一句。', '第二句。'])).toBe('第一句。第二句。');
    expect(joinTextSegments(['第一句', '第二句'])).toBe('第一句第二句');
  });
});
