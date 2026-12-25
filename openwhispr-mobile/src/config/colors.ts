import { Appearance } from 'react-native';
import {
  BRAND_GLASS_GRADIENT,
  DARK_TOKENS,
  LIGHT_TOKENS,
  THEME_TOKENS,
  type ThemeTokens,
} from './themeTokens.generated';
import {
  LIGHT_CANVAS,
  getChatColorsForScheme,
  resolveTokenColor,
  useThemePalette,
  type ColorScheme,
} from '@/hooks/useThemePalette';

export {
  BRAND_GLASS_GRADIENT,
  DARK_TOKENS,
  LIGHT_CANVAS,
  LIGHT_TOKENS,
  THEME_TOKENS,
  resolveTokenColor,
  useThemePalette,
  type ColorScheme,
  type ThemeTokens,
};

export const BRAND = LIGHT_TOKENS.brandSolid;

// Desktop Brand Glass vertical gradient (#5588F0 → #3466E2), shared across
// buttons, FABs, avatars, and the Swift keyboard/activity extensions.
export const BRAND_GRADIENT = BRAND_GLASS_GRADIENT;

export const APP_BACKGROUND = LIGHT_CANVAS;

export function getActiveColorScheme(): ColorScheme {
  return Appearance.getColorScheme() === 'dark' ? 'dark' : 'light';
}

export function iosColor(name: string, scheme?: ColorScheme): string {
  const resolvedScheme = scheme ?? getActiveColorScheme();
  return resolveTokenColor(name, resolvedScheme) ?? THEME_TOKENS[resolvedScheme].textPrimary;
}

export function getChatColors(scheme: ColorScheme = getActiveColorScheme()) {
  return getChatColorsForScheme(scheme);
}

// Default light snapshot for legacy static imports; prefer useThemePalette() + getChatColorsForScheme(scheme).
export const CHAT_COLORS = getChatColors('light');
