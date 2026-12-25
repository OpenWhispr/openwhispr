import React from 'react';
import { Platform, Switch, type SwitchProps } from 'react-native';
import { useThemePalette } from '@/hooks/useThemePalette';

export function SettingsSwitch(props: SwitchProps) {
  const { palette } = useThemePalette();
  const isAndroid = Platform.OS === 'android';
  return (
    <Switch
      trackColor={{
        true: palette.brandSolid,
        // Setting trackColor.false or thumbColor on iOS strips native UISwitch thumb shadow and off-track fill.
        false: isAndroid ? palette.surfaceTertiary : undefined,
      }}
      thumbColor={isAndroid ? palette.textOnSolid : undefined}
      {...props}
    />
  );
}
