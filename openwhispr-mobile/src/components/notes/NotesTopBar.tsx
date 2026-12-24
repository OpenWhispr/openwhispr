import type { ReactElement, ReactNode } from 'react';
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
  left?: ReactNode;
  rightExtra?: ReactNode;
  wrapTitle?: (heading: ReactElement) => ReactElement;
  /** Opens search. Without it there is no search button. */
  onSearchPress?: () => void;
};

// The title is centred across the whole row, so it is inset by a button's width on both sides
// to stay clear of Back and Search and stay optically centred when only one of them shows.
const TITLE_GUTTER = GLASS_CAPSULE_SIZE + 12;

/**
 * The Notes tab's header: Back (or optional left slot) on the left, optional centred title,
 * and glass Search + optional trailing slot (e.g. Account avatar) on the right.
 */
export function NotesTopBar({
  showBack,
  title,
  left,
  rightExtra,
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
        <View>{showBack ? <GlassBackButton fallbackRoute="/(tabs)/(notes)" /> : left}</View>

        {heading && (
          <View pointerEvents={wrapTitle ? 'box-none' : 'none'} style={styles.titleWrap}>
            {wrapTitle ? wrapTitle(heading) : heading}
          </View>
        )}

        <View className="flex-row items-center gap-2.5">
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
          ) : null}
          {rightExtra}
        </View>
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
