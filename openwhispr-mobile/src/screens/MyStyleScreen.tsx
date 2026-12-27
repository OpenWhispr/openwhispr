import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { Animated, Pressable, ScrollView, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { TabScreenHeader } from '@/components/ui/TabScreenHeader';
import { AccountAvatarButton } from '@/components/ui/AccountAvatarButton';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { readableColumn } from '@/components/ui/readableColumn';
import { DictionaryArt, SnippetsArt, StyleArt } from '@/components/features/myStyle/MyStyleArt';
import { useDictionaryStore } from '@/store/useDictionaryStore';
import { useSnippetsStore } from '@/store/useSnippetsStore';
import { useSharedDictionaryStore } from '@/store/useSharedDictionaryStore';
import { hasOpenWhisprKeyboard } from '@/lib/keyboardPlatform';
import { isMovedToSharedList } from '@/lib/sharedDictionaryHints';
import { useConfigStore } from '@/store/useConfigStore';
import { activeStyleLabel } from '@/lib/keyboardStyleRules';
import { reconcileKeyboardToneFromAppGroup } from '@/lib/keyboardToneSync';
import { safeHaptics } from '@/lib/utils';
import { useCardSurfaceStyle } from '@/components/ui/cardShadow';
import { usePressScale } from '@/hooks/useMotion';

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function StyleCard({
  testID,
  title,
  detail,
  description,
  art,
  href,
  accent = false,
}: {
  testID: string;
  title: string;
  detail: string | null;
  description: string;
  art: ReactNode;
  href: Href;
  accent?: boolean;
}) {
  const router = useRouter();
  const cardSurfaceStyle = useCardSurfaceStyle();
  const { scaleStyle, handlePressIn, handlePressOut } = usePressScale({ pressedScale: 0.98 });
  return (
    <Animated.View style={scaleStyle}>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={detail ? `${title}, ${detail}` : title}
        accessibilityHint={description}
        onPress={() => {
          safeHaptics('selection');
          router.push(href);
        }}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        style={cardSurfaceStyle}
        className="flex-row items-center gap-4 p-4 active:opacity-90"
      >
        <View
          style={{ borderCurve: 'continuous' }}
          className={`h-[76px] w-[76px] items-center justify-center rounded-[12px] border ${
            accent
              ? 'border-accent-solid/25 bg-accent-solid/10'
              : 'border-brand-border bg-brand-surface'
          }`}
        >
          {art}
        </View>
        <View className="min-w-0 flex-1 gap-[3px]">
          <Text className="text-[18px] font-semibold text-label">{title}</Text>
          {detail ? (
            <Text
              numberOfLines={1}
              className={`text-[14px] font-medium ${accent ? 'text-accent-text' : 'text-brand-text'}`}
            >
              {detail}
            </Text>
          ) : null}
          <Text className="text-[14px] leading-[19px] text-secondaryLabel">{description}</Text>
        </View>
        <SystemIcon name="chevron.right" mdName="ChevronRight" size={14} color="tertiaryLabel" />
      </Pressable>
    </Animated.View>
  );
}

/**
 * The My Style tab: one place for everything that makes OpenWhispr write like the user. Each
 * card opens its own screen in this tab's stack.
 */
export default function MyStyleScreen() {
  const insets = useSafeAreaInsets();

  const dictionaryEntries = useDictionaryStore((s) => s.entries);
  const sharedWordsLower = useSharedDictionaryStore((s) => s.sharedWordsLower);
  // Counted as the Dictionary screen lists them: words moved into a shared list are left out.
  const wordCount = useMemo(
    () => dictionaryEntries.filter((e) => !isMovedToSharedList(e, sharedWordsLower)).length,
    [dictionaryEntries, sharedWordsLower],
  );
  const dictionaryLoaded = useDictionaryStore((s) => s.isLoaded);
  const loadDictionary = useDictionaryStore((s) => s.load);
  const snippetCount = useSnippetsStore((s) => s.entries.length);
  const snippetsLoaded = useSnippetsStore((s) => s.isLoaded);
  const loadSnippets = useSnippetsStore((s) => s.load);
  const styleLabel = useConfigStore((s) => activeStyleLabel(s.config));

  useEffect(() => {
    if (!dictionaryLoaded) loadDictionary();
  }, [dictionaryLoaded, loadDictionary]);
  useEffect(() => {
    if (!snippetsLoaded) loadSnippets();
  }, [snippetsLoaded, loadSnippets]);

  useFocusEffect(
    useCallback(() => {
      if (hasOpenWhisprKeyboard()) {
        reconcileKeyboardToneFromAppGroup().catch(() => {});
      }
    }, []),
  );

  return (
    <View className="flex-1 bg-systemBackground">
      <TabScreenHeader
        left={
          <Text
            accessibilityRole="header"
            numberOfLines={2}
            className="text-[14px] font-medium text-secondaryLabel"
          >
            Teach OpenWhispr to write like you.
          </Text>
        }
        right={<AccountAvatarButton />}
      />
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{ paddingTop: 12, paddingBottom: insets.bottom + 120 }}
      >
        <View className="px-4" style={readableColumn}>
          <View className="gap-3">
            <StyleCard
              testID="my-style-dictionary"
              title="Dictionary"
              detail={dictionaryLoaded ? countLabel(wordCount, 'word', 'words') : null}
              description="Teach it names and terms"
              art={<DictionaryArt />}
              href="/(tabs)/(dictionary)/dictionary"
            />
            <StyleCard
              testID="my-style-snippets"
              title="Snippets"
              detail={snippetsLoaded ? countLabel(snippetCount, 'snippet', 'snippets') : null}
              description="Save shortcuts for text you type often"
              art={<SnippetsArt />}
              href="/(tabs)/(dictionary)/snippets"
            />
            {hasOpenWhisprKeyboard() ? (
              <StyleCard
                testID="my-style-style"
                title="Style"
                detail={styleLabel}
                description="Choose how you sound"
                art={<StyleArt />}
                href="/(tabs)/(dictionary)/style"
                accent
              />
            ) : null}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}
