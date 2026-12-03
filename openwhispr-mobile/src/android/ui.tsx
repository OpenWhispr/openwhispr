import React from 'react';
import { View, Pressable, ActivityIndicator, type ViewStyle } from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon, type LucideIconName } from '@/components/ui/SystemIcon';
import { makeStyles, useTheme, type AndroidTheme } from './ThemeProvider';

/** The older Android pages' palette (Models, Permissions, meeting setup), per scheme. */
function uiPalette({ scheme, tokens: k }: AndroidTheme) {
  return {
    ink: k.ink,
    muted: k.secondary,
    blue: k.accent,
    soft: scheme === 'dark' ? k.accentSoft : '#EEF2FC',
    line: k.track,
    white: k.surface,
    /** Words on the blue button. */
    onBlue: k.onGlass,
    /** The blue button: the accent in light, the brand glass's blue in dark (white reads on it). */
    button: scheme === 'dark' ? k.glassBottom : k.accent,
  };
}

const palettes: Partial<Record<AndroidTheme['scheme'], ReturnType<typeof uiPalette>>> = {};

/** The palette for the scheme in use. Read it at render; a switch repaints in place. */
export function useUiPalette() {
  const theme = useTheme();
  return (palettes[theme.scheme] ??= uiPalette(theme));
}

/** The shared page styles for the scheme in use. */
export const useUiStyles = makeStyles((theme) => {
  const palette = uiPalette(theme);
  return {
    content: {
      padding: 20,
      gap: 24,
      paddingBottom: 36,
      width: '100%',
      maxWidth: 680,
      alignSelf: 'center',
    },
    title: {
      fontSize: 32,
      lineHeight: 39,
      fontWeight: '600',
      color: palette.ink,
      letterSpacing: -0.8,
    },
    heading: {
      fontSize: 21,
      lineHeight: 28,
      fontWeight: '600',
      color: palette.ink,
      letterSpacing: -0.5,
    },
    body: { fontSize: 16, lineHeight: 24, color: palette.muted },
    caption: { fontSize: 13, lineHeight: 19, color: palette.muted },
    card: {
      backgroundColor: palette.white,
      padding: 20,
      borderRadius: 20,
      gap: 12,
      borderWidth: 1,
      borderColor: palette.line,
    },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    button: {
      minHeight: 54,
      borderRadius: 28,
      backgroundColor: palette.button,
      paddingHorizontal: 22,
      paddingVertical: 15,
      alignItems: 'center',
      justifyContent: 'center',
    },
    buttonText: { color: palette.onBlue, fontWeight: '600', fontSize: 16 },
  } as const;
});
export function Button({
  label,
  onPress,
  secondary,
  disabled,
  busy,
}: {
  label: string;
  onPress: () => void;
  secondary?: boolean;
  disabled?: boolean;
  busy?: boolean;
}) {
  const styles = useUiStyles();
  const palette = useUiPalette();
  return (
    <Pressable
      cssInterop={false}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled || busy), busy: Boolean(busy) }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && { backgroundColor: palette.soft },
        (disabled || busy) && { opacity: 0.5 },
        pressed && { opacity: 0.75 },
      ]}
    >
      {busy ? (
        <ActivityIndicator color={secondary ? palette.blue : palette.onBlue} />
      ) : (
        <Text style={[styles.buttonText, secondary && { color: palette.ink }]}>{label}</Text>
      )}
    </Pressable>
  );
}
export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  const styles = useUiStyles();
  return <View style={[styles.card, style]}>{children}</View>;
}
export function Row({
  title,
  detail,
  onPress,
  icon,
  disabled = false,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  icon?: LucideIconName;
  disabled?: boolean;
}) {
  const styles = useUiStyles();
  const palette = useUiPalette();
  return (
    <Pressable
      cssInterop={false}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { minHeight: 60, paddingVertical: 12, opacity: disabled ? 0.5 : pressed ? 0.6 : 1 },
      ]}
    >
      {icon && (
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            backgroundColor: palette.soft,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <SystemIcon name="circle" mdName={icon} size={18} color={palette.blue} />
        </View>
      )}
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={{ fontSize: 17, color: palette.ink }}>{title}</Text>
        {detail && <Text style={styles.caption}>{detail}</Text>}
      </View>
      <SystemIcon name="chevron.right" mdName="ChevronRight" size={17} color={palette.muted} />
    </Pressable>
  );
}
