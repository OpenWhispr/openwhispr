import React, { Children, isValidElement, ReactNode } from 'react';
import { View, Pressable, StyleSheet } from 'react-native';
import { CARD_SHADOW } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';
import {
  NOTES_GROUP_RADIUS,
  NOTES_ROW_CONTENT_INSET,
  NOTES_ROW_PADDING_X,
  NOTES_ROW_PADDING_Y,
} from './tokens';

type GroupedListProps = {
  radius?: number;
  /** Left inset of dividers between rows. Defaults to the icon-column width;
   * override (e.g. to NOTES_ROW_PADDING_X) when rows have no leading icon. */
  dividerInset?: number;
  /** Use a subtle tinted fill instead of the default opaque card bg. */
  tinted?: boolean;
  children: ReactNode;
};

type GroupedListRowProps = {
  leadingIconSlot?: ReactNode;
  contentInsetLeft?: number;
  onPress?: () => void;
  onLongPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityRole?: 'button';
  testID?: string;
  children: ReactNode;
};

function Row({
  leadingIconSlot,
  contentInsetLeft = NOTES_ROW_CONTENT_INSET,
  onPress,
  onLongPress,
  disabled,
  accessibilityLabel,
  accessibilityRole,
  testID,
  children,
}: GroupedListRowProps) {
  return (
    <Pressable
      // An accessible row hides nested controls from VoiceOver, so only pressable rows group.
      accessible={Boolean(onPress || onLongPress)}
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={disabled === undefined ? undefined : { disabled }}
      testID={testID}
      className="flex-row items-center active:bg-tertiarySystemFill"
      style={{
        paddingHorizontal: NOTES_ROW_PADDING_X,
        paddingVertical: NOTES_ROW_PADDING_Y,
      }}
    >
      {leadingIconSlot != null && (
        <View
          className="items-start justify-center"
          style={{ width: contentInsetLeft - NOTES_ROW_PADDING_X }}
        >
          {leadingIconSlot}
        </View>
      )}
      <View className="min-w-0 flex-1">{children}</View>
    </Pressable>
  );
}

export function GroupedList({
  radius = NOTES_GROUP_RADIUS,
  dividerInset = NOTES_ROW_CONTENT_INSET,
  tinted = false,
  children,
}: GroupedListProps) {
  const { palette, isDark } = useThemePalette();
  const rows = Children.toArray(children).filter(isValidElement);
  const radiusStyle = { borderRadius: radius };

  return (
    <View
      className={tinted ? undefined : 'bg-surface-primary'}
      style={[!tinted && !isDark && CARD_SHADOW, styles.continuous, radiusStyle]}
    >
      <View
        className={
          tinted
            ? 'overflow-hidden border border-border-default bg-surface-secondary'
            : 'overflow-hidden border border-border-default bg-surface-primary'
        }
        style={[
          !tinted && { backgroundColor: palette.surfacePrimary },
          styles.continuous,
          radiusStyle,
        ]}
      >
        {rows.map((row, i) => (
          <React.Fragment key={i}>
            {row}
            {i < rows.length - 1 && (
              <View
                className="bg-border-default"
                style={{ marginLeft: dividerInset, height: StyleSheet.hairlineWidth }}
              />
            )}
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

GroupedList.Row = Row;

const styles = StyleSheet.create({
  continuous: {
    borderCurve: 'continuous',
  },
});
