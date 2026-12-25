import React from 'react';
import {
  View,
  Pressable,
  StyleSheet,
  TextInput,
  type TextInputProps,
  type AccessibilityState,
} from 'react-native';
import { Text } from '@/components/ui/Text';
import { SystemIcon, type LucideIconName } from './SystemIcon';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';

type SettingsRowIconProps =
  | { icon: string; mdIcon?: LucideIconName; iconElement?: never }
  | { icon?: never; mdIcon?: never; iconElement: React.ReactNode };

type SettingsRowProps = SettingsRowIconProps & {
  iconBg?: string;
  iconStyle?: 'tile' | 'line';
  title: string;
  description?: string;
  subtitle?: string;
  onPress?: () => void;
  rightElement?: React.ReactNode;
  destructive?: boolean;
  showChevron?: boolean;
  selected?: boolean;
  accessibilityState?: AccessibilityState;
  // Shown right after the description, such as a help button.
  descriptionAccessory?: React.ReactNode;
  // Dims the icon and title and ignores taps; the description stays legible to say why.
  disabled?: boolean;
};

export function SettingsRow({
  icon,
  mdIcon,
  iconElement,
  iconBg = BRAND,
  iconStyle = 'line',
  title,
  description,
  subtitle,
  onPress,
  rightElement,
  destructive = false,
  showChevron = true,
  selected = false,
  accessibilityState,
  descriptionAccessory,
  disabled = false,
}: SettingsRowProps) {
  const isLine = iconStyle === 'line';
  const dimmed = disabled ? 'opacity-40' : '';
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      disabled={disabled || (!onPress && !rightElement)}
      accessibilityState={{
        selected,
        ...accessibilityState,
        disabled: disabled || accessibilityState?.disabled,
      }}
      className={selected ? 'bg-brand/10 active:bg-brand/20' : 'active:bg-tertiarySystemFill'}
    >
      <View
        className={
          isLine
            ? 'flex-row items-center gap-4 px-4 py-3.5'
            : 'flex-row items-center gap-3 px-4 py-2.5'
        }
      >
        {isLine ? (
          <View className={`h-6 w-6 items-center justify-center ${dimmed}`}>
            {iconElement ??
              (icon ? (
                <SystemIcon
                  name={icon}
                  mdName={mdIcon}
                  size={20}
                  color={destructive ? 'systemRed' : 'secondaryLabel'}
                />
              ) : null)}
          </View>
        ) : (
          <View
            style={{ backgroundColor: iconBg, borderCurve: 'continuous' }}
            className="h-7 w-7 items-center justify-center rounded-md"
          >
            {iconElement ??
              (icon ? <SystemIcon name={icon} mdName={mdIcon} size={15} color="#FFF" /> : null)}
          </View>
        )}

        <View
          className={
            subtitle && !rightElement && !description ? 'min-w-0 max-w-[55%] shrink' : 'flex-1'
          }
        >
          <Text
            numberOfLines={1}
            className={`${destructive ? 'text-[17px] text-systemRed' : 'text-[17px] text-label'} ${dimmed}`}
          >
            {title}
          </Text>
          {description && descriptionAccessory ? (
            <View className="mt-0.5 flex-row items-center gap-1.5">
              <Text className="flex-shrink text-[13px] text-secondaryLabel">{description}</Text>
              {descriptionAccessory}
            </View>
          ) : description ? (
            <Text className="mt-0.5 text-[13px] text-secondaryLabel">{description}</Text>
          ) : null}
        </View>

        {subtitle && !rightElement ? (
          <Text
            numberOfLines={1}
            className={
              description
                ? 'max-w-[45%] shrink text-[15px] text-secondaryLabel'
                : 'min-w-0 flex-1 text-right text-[15px] text-secondaryLabel'
            }
          >
            {subtitle}
          </Text>
        ) : null}

        {rightElement}

        {showChevron && onPress && !rightElement ? (
          <SystemIcon name="chevron.right" mdName="ChevronRight" size={13} color="tertiaryLabel" />
        ) : null}
      </View>
    </Pressable>
  );
}

type SettingsTextFieldRowProps = TextInputProps & {
  icon: string;
  mdIcon?: LucideIconName;
  label?: string;
  trailing?: React.ReactNode;
};

// A text field laid out like a SettingsRow, so it sits in the same card with aligned separators.
export function SettingsTextFieldRow({
  icon,
  mdIcon,
  label,
  trailing,
  editable = true,
  style,
  ...inputProps
}: SettingsTextFieldRowProps) {
  const { palette } = useThemePalette();
  return (
    <View className="min-h-[50px] flex-row items-center gap-4 px-4">
      <View className="h-6 w-6 items-center justify-center">
        <SystemIcon name={icon} mdName={mdIcon} size={20} color="secondaryLabel" />
      </View>
      {label ? <Text className="w-[84px] text-[17px] text-label">{label}</Text> : null}
      <TextInput
        placeholderTextColor={palette.textTertiary}
        autoCorrect={false}
        editable={editable}
        className={`flex-1 py-3 text-[17px] text-label ${editable ? '' : 'opacity-40'}`}
        style={[{ fontFamily: AppFont.regular }, style]}
        {...inputProps}
      />
      {trailing}
    </View>
  );
}

type SettingsSectionProps = {
  title?: string;
  borderless?: boolean;
  children: React.ReactNode;
};

export function SettingsSection({ title, borderless = false, children }: SettingsSectionProps) {
  const { isDark } = useThemePalette();
  const childArray = React.Children.toArray(children);
  return (
    <View className="mb-6">
      {title ? (
        <Text className="mb-1.5 px-6 text-[11px] font-semibold uppercase tracking-wider text-secondaryLabel">
          {title}
        </Text>
      ) : null}

      <View
        className={borderless ? 'mx-4' : 'mx-4 bg-surface-primary'}
        style={borderless ? undefined : [styles.cardRadius, !isDark && CARD_SHADOW]}
      >
        <View
          style={styles.cardInner}
          className={
            borderless
              ? 'overflow-hidden rounded-[16px]'
              : 'overflow-hidden rounded-[16px] border border-border-default'
          }
        >
          {childArray.map((child, i) => (
            <React.Fragment key={i}>
              {i > 0 ? (
                <View
                  className="ml-14 bg-border-default"
                  style={{ height: StyleSheet.hairlineWidth }}
                />
              ) : null}
              {child}
            </React.Fragment>
          ))}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  cardRadius: {
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
  },
  cardInner: {
    borderCurve: 'continuous',
  },
});
