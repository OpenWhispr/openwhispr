import { Appearance } from 'react-native';
import type { AppearancePreference } from '@/types';

export const APPEARANCE_OPTIONS: readonly { value: AppearancePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const;

export function applyAppearancePreference(preference: AppearancePreference | undefined): void {
  const resolved: AppearancePreference = preference ?? 'system';
  // React Native 0.88 expects 'unspecified' (not null) to restore system appearance;
  // NativeWind's colorScheme.set('system') passes null and leaves Appearance.getColorScheme() stale.
  Appearance.setColorScheme?.(resolved === 'system' ? 'unspecified' : resolved);
}
