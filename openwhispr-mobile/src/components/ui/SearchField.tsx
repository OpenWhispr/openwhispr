import { ReactNode, forwardRef } from 'react';
import { View, TextInput, type TextInputProps, type TextInputInstance } from 'react-native';
import { Glass } from '@/components/ui/Glass';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';

/** A round glass capsule, the height of the glass close button that sits beside it. */
export const SEARCH_FIELD_HEIGHT = 44;

type SearchFieldProps = {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  onSubmit?: () => void;
  /** Slot rendered at the trailing edge inside the field (e.g. mic icon). */
  rightSlot?: ReactNode;
  accessibilityLabel?: string;
  returnKeyType?: TextInputProps['returnKeyType'];
  autoFocus?: boolean;
};

export const SearchField = forwardRef<TextInputInstance, SearchFieldProps>(function SearchField(
  {
    value,
    onChangeText,
    placeholder = 'Search',
    onSubmit,
    rightSlot,
    accessibilityLabel = 'Search',
    returnKeyType = 'search',
    autoFocus,
  },
  ref,
) {
  const { palette, isDark } = useThemePalette();
  return (
    <Glass
      style={{
        flex: 1,
        height: SEARCH_FIELD_HEIGHT,
        borderRadius: SEARCH_FIELD_HEIGHT / 2,
        borderWidth: 1,
        borderColor: palette.borderDefault,
        ...(isDark ? null : { boxShadow: '0px 1px 4px rgba(0, 0, 0, 0.06)' }),
      }}
    >
      <View className="flex-1 flex-row items-center gap-2 pl-4 pr-3">
        <SystemIcon name="magnifyingglass" mdName="Search" size={16} color="secondaryLabel" />
        <TextInput
          ref={ref}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={palette.textTertiary}
          returnKeyType={returnKeyType}
          onSubmitEditing={onSubmit}
          accessibilityLabel={accessibilityLabel}
          autoCorrect={false}
          autoCapitalize="none"
          autoFocus={autoFocus}
          clearButtonMode="while-editing"
          className="flex-1 py-0 text-[15px] text-label"
          style={{ fontFamily: AppFont.regular }}
        />
        {rightSlot}
      </View>
    </Glass>
  );
});
