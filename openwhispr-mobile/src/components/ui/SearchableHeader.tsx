import { useRef } from 'react';
import { View, type TextInputInstance } from 'react-native';
import { TabScreenHeader } from '@/components/ui/TabScreenHeader';
import { GlassBackButton } from '@/components/ui/GlassBackButton';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { SEARCH_FIELD_HEIGHT, SearchField } from '@/components/ui/SearchField';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { readableColumn } from '@/components/ui/readableColumn';
import { safeHaptics } from '@/lib/utils';
import type { Href } from 'expo-router';

type Props = {
  title: string;
  /** Where Back goes when there is nothing to pop to. */
  fallbackRoute: Href;
  searching: boolean;
  onSearchingChange: (searching: boolean) => void;
  query: string;
  onQueryChange: (query: string) => void;
  searchPlaceholder: string;
  /** Hides the search button, e.g. while the list is empty. */
  canSearch?: boolean;
};

/**
 * A stack screen header with Back, a centred title and a glass search button. Search opens in
 * the header itself: the field takes the row, and a glass X clears it and closes it again.
 */
export function SearchableHeader({
  title,
  fallbackRoute,
  searching,
  onSearchingChange,
  query,
  onQueryChange,
  searchPlaceholder,
  canSearch = true,
}: Props) {
  const insets = useSafeAreaInsets();
  const inputRef = useRef<TextInputInstance>(null);

  if (searching) {
    return (
      <View className="px-4" style={[readableColumn, { paddingTop: insets.top + 8 }]}>
        <View className="min-h-[44px] flex-row items-center gap-3">
          <SearchField
            ref={inputRef}
            value={query}
            onChangeText={onQueryChange}
            placeholder={searchPlaceholder}
            accessibilityLabel={searchPlaceholder}
            autoFocus
          />
          <GlassIconButton
            size={SEARCH_FIELD_HEIGHT}
            accessibilityLabel="Close search"
            onPress={() => {
              safeHaptics('selection');
              onQueryChange('');
              onSearchingChange(false);
            }}
          >
            <SystemIcon name="xmark" mdName="X" size={14} color="label" />
          </GlassIconButton>
        </View>
      </View>
    );
  }

  return (
    <TabScreenHeader
      title={title}
      left={<GlassBackButton fallbackRoute={fallbackRoute} />}
      right={
        canSearch ? (
          <GlassIconButton
            accessibilityLabel={searchPlaceholder}
            onPress={() => {
              safeHaptics('selection');
              onSearchingChange(true);
            }}
          >
            <SystemIcon name="magnifyingglass" mdName="Search" size={16} color="label" />
          </GlassIconButton>
        ) : undefined
      }
    />
  );
}
