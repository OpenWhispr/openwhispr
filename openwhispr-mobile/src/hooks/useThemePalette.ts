import { Appearance, useColorScheme } from 'react-native';
import { THEME_TOKENS, type ThemeTokens } from '@/config/themeTokens.generated';

export type ColorScheme = 'light' | 'dark';

// Slightly deeper than desktop's #f7f7f7 in Light Mode so iOS 26 Liquid Glass
// controls and white #ffffff cards keep crisp separation on mobile.
export const LIGHT_CANVAS = '#f2f2f2';

export function getCanvasColor(scheme: ColorScheme): string {
  return scheme === 'dark' ? THEME_TOKENS.dark.surfaceSecondary : LIGHT_CANVAS;
}

export function useThemePalette(): {
  palette: ThemeTokens;
  canvas: string;
  isDark: boolean;
  scheme: ColorScheme;
} {
  const rawScheme = useColorScheme();
  const scheme: ColorScheme = rawScheme === 'dark' ? 'dark' : 'light';
  return {
    palette: THEME_TOKENS[scheme],
    canvas: getCanvasColor(scheme),
    isDark: scheme === 'dark',
    scheme,
  };
}

function tokenTable(scheme: ColorScheme): Record<string, string> {
  const p = THEME_TOKENS[scheme];
  const isDark = scheme === 'dark';
  const canvas = getCanvasColor(scheme);
  return {
    // Canonical desktop token names
    ...p,
    // Semantic mobile aliases mapped to desktop tokens
    brand: p.brandSolid,
    label: p.textPrimary,
    secondaryLabel: p.textSecondary,
    tertiaryLabel: p.textTertiary,
    quaternaryLabel: isDark ? 'rgba(134, 134, 134, 0.65)' : 'rgba(150, 147, 147, 0.65)',
    systemBackground: canvas,
    systemGroupedBackground: canvas,
    secondarySystemBackground: p.surfaceTertiary,
    secondarySystemGroupedBackground: p.surfacePrimary,
    tertiarySystemFill: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)',
    quaternarySystemFill: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.04)',
    separator: p.borderDefault,
    link: p.brandText,
    systemRed: p.redSolid,
    systemGreen: p.greenSolid,
    systemBlue: p.brandSolid,
    systemPurple: p.accentSolid,
    systemOrange: p.amberSolid,
    systemIndigo: p.accentSolid,
    systemPink: p.redSolid,
    systemGray2: p.textTertiary,
  };
}

const TOKEN_TABLES: Record<ColorScheme, Record<string, string>> = {
  light: tokenTable('light'),
  dark: tokenTable('dark'),
};

export function resolveTokenColor(name: string, scheme?: ColorScheme): string | undefined {
  const resolvedScheme: ColorScheme =
    scheme ?? (Appearance.getColorScheme() === 'dark' ? 'dark' : 'light');
  return TOKEN_TABLES[resolvedScheme][name];
}

export function getChatColorsForScheme(scheme: ColorScheme) {
  const p = THEME_TOKENS[scheme];
  const isDark = scheme === 'dark';
  return {
    darkFill: p.textPrimary,
    hairline: p.borderDefault,
    neutralRing: p.borderHover,
    neutralTrack: p.surfaceTertiary,
    successForeground: p.greenText,
    successBackground: p.greenSurface,
    errorForeground: p.redText,
    errorBackground: p.redSurface,
    listeningRing: isDark ? 'rgba(69, 119, 233, 0.32)' : 'rgba(69, 119, 233, 0.22)',
    watermark: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.035)',
    onGradient: p.textOnSolid,
    onGradientSubtle: 'rgba(255, 255, 255, 0.6)',
  } as const;
}
