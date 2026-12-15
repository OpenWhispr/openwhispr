import type { ViewStyle } from 'react-native';

/**
 * The soft gray shadow that edges the app's cards in place of a border (as GroupedList does).
 * Cards carry no outline: `separator` is a platform color, so NativeWind can't apply opacity to it
 * and `border-separator/40` draws a solid black line.
 */
export const CARD_SHADOW: ViewStyle = { boxShadow: '0px 2px 8px rgba(0, 0, 0, 0.10)' };
