import { APP_BACKGROUND } from '@/config/colors';
import { contentReadableInset, horizontalSafeAreaStyle } from '../horizontalSafeArea';

// The iPhone Duo's outer display keeps its status cluster and the tab bar in a column down the
// right edge; a phone in portrait has no side insets.
const NO_SIDES = { left: 0, right: 0 };
const RIGHT_COLUMN = { left: 0, right: 76 };

describe('horizontalSafeAreaStyle', () => {
  it('pads only the sides that have a safe area, on the page background', () => {
    expect(horizontalSafeAreaStyle(RIGHT_COLUMN)).toEqual({
      paddingLeft: 0,
      paddingRight: 76,
      backgroundColor: APP_BACKGROUND,
    });
    expect(horizontalSafeAreaStyle(NO_SIDES)).toMatchObject({ paddingLeft: 0, paddingRight: 0 });
  });
});

describe('contentReadableInset', () => {
  it('measures the column from the width the side insets leave', () => {
    // Inner display sideways: 951 pt less a 70 pt column leaves 881, so the margin is 104.5.
    expect(contentReadableInset(951, { left: 0, right: 70 })).toBe(104.5);
    expect(contentReadableInset(951, NO_SIDES)).toBe(139.5);
  });

  it('stays at zero when the content is narrower than the column', () => {
    expect(contentReadableInset(466, RIGHT_COLUMN)).toBe(0);
    expect(contentReadableInset(669, NO_SIDES)).toBe(0);
  });
});
