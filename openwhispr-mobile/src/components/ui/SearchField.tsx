import { ReactNode, forwardRef } from 'react';
import {
  View,
  TextInput,
  PlatformColor,
  type TextInputProps,
  type TextInputInstance,
} from 'react-native';
import { Glass } from '@/components/ui/Glass';
import { SystemIcon } from '@/components/ui/SystemIcon';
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
  return (
    <Glass
      style={{
        flex: 1,
        height: SEARCH_FIELD_HEIGHT,
        borderRadius: SEARCH_FIELD_HEIGHT / 2,
        boxShadow: '0px 2px 8px rgba(0, 0, 0, 0.08)',
      }}
    >
      <View className="flex-1 flex-row items-center gap-2 pl-4 pr-3">
        <SystemIcon name="magnifyingglass" mdName="Search" size={16} color="secondaryLabel" />
        <TextInput
          ref={ref}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={PlatformColor('secondaryLabel') as unknown as string}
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
