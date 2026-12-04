import type { ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import { Text } from '@/components/ui/Text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GlassBackButton } from '@/components/ui/GlassBackButton';
import { GlassIconButton, GLASS_CAPSULE_SIZE } from '@/components/ui/GlassIconButton';
import { readableColumn } from '@/components/ui/readableColumn';
import { safeHaptics } from '@/lib/utils';

type NotesTopBarProps = {
  showBack?: boolean;
  title?: string;
  wrapTitle?: (heading: ReactElement) => ReactElement;
  /** Opens search. Without it there is no search button. */
  onSearchPress?: () => void;
};

// The title is centred across the whole row, so it is inset by a button's width on both sides
// to stay clear of Back and Search and stay optically centred when only one of them shows.
const TITLE_GUTTER = GLASS_CAPSULE_SIZE + 12;

/**
 * The Notes tab's header: Back when nested, the centred title (or the workspace switcher in its
 * place) and a glass search button that opens full-screen search.
 */
export function NotesTopBar({
  showBack,
  title,
  wrapTitle,
  onSearchPress,
}: NotesTopBarProps): ReactElement {
  const insets = useSafeAreaInsets();
  const heading = title ? (
    <Text
      accessibilityRole="header"
      numberOfLines={1}
      className="text-[17px] font-semibold text-label"
    >
      {title}
    </Text>
  ) : null;

  return (
    <View className="px-4" style={[readableColumn, { paddingTop: insets.top + 8 }]}>
      <View className="min-h-[44px] flex-row items-center justify-between">
        {showBack ? <GlassBackButton fallbackRoute="/(tabs)/(notes)" /> : <View />}

        {heading && (
          <View pointerEvents={wrapTitle ? 'box-none' : 'none'} style={styles.titleWrap}>
            {wrapTitle ? wrapTitle(heading) : heading}
          </View>
        )}

        {onSearchPress ? (
          <GlassIconButton
            accessibilityLabel="Search notes"
            onPress={() => {
              safeHaptics('selection');
              onSearchPress();
            }}
          >
            <SystemIcon name="magnifyingglass" mdName="Search" size={16} color="label" />
          </GlassIconButton>
        ) : (
          <View />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  titleWrap: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: TITLE_GUTTER,
    right: TITLE_GUTTER,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
