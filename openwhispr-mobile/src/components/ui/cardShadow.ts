import type { ViewStyle } from 'react-native';
import { useThemePalette } from '@/hooks/useThemePalette';

/** Universal card corner radius across the mobile app (aligned with desktop CARD_SURFACE_CLASS). */
export const CARD_RADIUS = 16;

/** Subtle elevation shadow for cards in Light mode; Dark mode uses flat 1px hairlines. */
export const CARD_SHADOW: ViewStyle = { boxShadow: '0px 1px 3px rgba(0, 0, 0, 0.04)' };

export function useCardSurfaceStyle(radius: number = CARD_RADIUS): ViewStyle {
  const { palette, isDark } = useThemePalette();
  return {
    borderRadius: radius,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: palette.borderDefault,
    backgroundColor: palette.surfacePrimary,
    ...(isDark ? null : CARD_SHADOW),
  };
}
