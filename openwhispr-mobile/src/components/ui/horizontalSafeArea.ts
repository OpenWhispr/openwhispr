import { useMemo } from 'react';
import { useWindowDimensions, type ViewStyle } from 'react-native';
import { useSafeAreaInsets, type EdgeInsets } from 'react-native-safe-area-context';
import { APP_BACKGROUND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { readableInset } from '@/components/ui/readableColumn';

type SideInsets = Pick<EdgeInsets, 'left' | 'right'>;

/**
 * Keeps a screen's content out of the side safe areas. A phone has none in portrait, but the
 * iPhone Duo's outer display keeps its status cluster and the tab bar in a column down the right
 * edge, and system apps stop their content short of it. Used as a native stack's `contentStyle`,
 * so native headers keep their own layout; the strip it leaves shows the same page background
 * every screen uses.
 */
export function horizontalSafeAreaStyle(
  { left, right }: SideInsets,
  backgroundColor: string = APP_BACKGROUND,
): ViewStyle {
  return { paddingLeft: left, paddingRight: right, backgroundColor };
}

export function useHorizontalSafeAreaStyle(): ViewStyle {
  const { left, right } = useSafeAreaInsets();
  const { palette } = useThemePalette();
  return useMemo(
    () => horizontalSafeAreaStyle({ left, right }, palette.surfaceSecondary),
    [left, right, palette.surfaceSecondary],
  );
}

/**
 * The margin on each side of the readable column inside the content area that
 * `horizontalSafeAreaStyle` leaves, for absolutely positioned views in a screen.
 */
export function contentReadableInset(windowWidth: number, { left, right }: SideInsets): number {
  return readableInset(windowWidth - left - right);
}

export function useReadableInset(): number {
  const { width } = useWindowDimensions();
  const { left, right } = useSafeAreaInsets();
  return contentReadableInset(width, { left, right });
}
