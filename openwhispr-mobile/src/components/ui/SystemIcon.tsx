import React from 'react';
import { Image } from 'expo-image';
import * as LucideIcons from 'lucide-react-native';
import { resolveTokenColor, useThemePalette } from '@/hooks/useThemePalette';

const IS_IOS = process.env.EXPO_OS === 'ios';

export type SystemIconColor =
  | 'label'
  | 'secondaryLabel'
  | 'tertiaryLabel'
  | 'quaternaryLabel'
  | 'systemBackground'
  | 'link'
  | 'separator'
  | 'brand'
  | 'systemRed'
  | 'systemGreen'
  | 'systemBlue'
  | 'systemOrange'
  | 'systemPurple'
  | 'accentSolid'
  | 'brandText'
  | 'greenSolid'
  | 'redSolid'
  | 'amberSolid'
  | string;
export type LucideIconName = keyof typeof LucideIcons;

type SystemIconProps = {
  name: string;
  mdName?: LucideIconName;
  size?: number;
  color?: SystemIconColor;
};

export function SystemIcon({ name, mdName, size = 18, color = 'label' }: SystemIconProps) {
  const { palette, scheme } = useThemePalette();
  const tint = color ? (resolveTokenColor(color, scheme) ?? color) : undefined;

  if (IS_IOS) {
    return <Image source={`sf:${name}`} style={{ width: size, height: size }} tintColor={tint} />;
  }

  if (!mdName) {
    if (__DEV__) console.warn(`SystemIcon "${name}" missing mdName for Android fallback.`);
    return null;
  }

  const LucideIcon = LucideIcons[mdName] as React.ComponentType<{
    size?: number;
    color?: string;
  }>;
  return <LucideIcon size={size} color={tint ?? palette.textPrimary} />;
}
