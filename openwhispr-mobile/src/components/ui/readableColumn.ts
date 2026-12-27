import type { ViewStyle } from 'react-native';

/**
 * The widest a column of text or rows should get: UIKit's `readableContentGuide` width at the
 * default text size. Wide windows (the iPhone Duo's inner display turned sideways, about 951 pt,
 * or an iPad) centre their content in a column this wide instead of stretching lines and rows
 * across the screen; anything narrower, the Duo's 669 pt inner display upright included, is
 * unchanged.
 */
export const READABLE_CONTENT_MAX_WIDTH = 672;

/**
 * Centres a view in a column no wider than READABLE_CONTENT_MAX_WIDTH. Works on a scroll view's
 * `contentContainerStyle`, which keeps the margins scrollable, and on any child of a full-width
 * column.
 */
export const readableColumn: ViewStyle = {
  width: '100%',
  maxWidth: READABLE_CONTENT_MAX_WIDTH,
  alignSelf: 'center',
};

/**
 * The margin on each side of a READABLE_CONTENT_MAX_WIDTH column centred in a window this wide,
 * for absolutely positioned views (sheets, floating pills) that `readableColumn` can't centre.
 */
export function readableInset(windowWidth: number): number {
  return Math.max(0, (windowWidth - READABLE_CONTENT_MAX_WIDTH) / 2);
}
