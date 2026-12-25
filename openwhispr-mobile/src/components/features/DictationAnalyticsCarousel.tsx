import React, { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, {
  Circle,
  Defs,
  LinearGradient as SvgLinearGradient,
  Path,
  Stop,
} from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { READABLE_CONTENT_MAX_WIDTH } from '@/components/ui/readableColumn';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SPRING_GENTLE, useReducedMotionFlag } from '@/hooks/useMotion';
import { computeDictationStats } from '@/lib/dictationStats';
import { localDateKey } from '@/lib/groupByDay';
import { safeHaptics } from '@/lib/utils';
import type { Transcript } from '@/types';

const HORIZONTAL_INSET = 16;
const CARD_GAP = HORIZONTAL_INSET;
const SPARKLINE_MAX_HEIGHT = 54;
const SPARKLINE_MIN_BAR_HEIGHT = 4;
const SPARKLINE_MIN_ACTIVE_HEIGHT = 8;

const EMPTY_CARD_LOCATIONS = [0, 0.65] as const;

const SLIDE_LABELS = ['Total Words Dictated', 'Dictation Streak', 'Total dictations'] as const;

function formatDays(count: number): string {
  return `${count} ${count === 1 ? 'day' : 'days'}`;
}

function formatWordsAvg(count: number): string {
  return `On average you speak ${count.toLocaleString()} ${count === 1 ? 'word' : 'words'} per dictation`;
}

function StreakFlameIllustration({ size = 44 }: { size?: number }) {
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const outerId = `${idPrefix}-outer`;
  const midId = `${idPrefix}-mid`;
  const coreId = `${idPrefix}-core`;

  return (
    <Svg width={size} height={size} viewBox="0 0 56 56" fill="none">
      <Defs>
        <SvgLinearGradient
          id={outerId}
          x1="28"
          y1="6"
          x2="28"
          y2="50"
          gradientUnits="userSpaceOnUse"
        >
          <Stop offset="0%" stopColor="#FFB800" />
          <Stop offset="48%" stopColor="#FF6B00" />
          <Stop offset="100%" stopColor="#E63900" />
        </SvgLinearGradient>
        <SvgLinearGradient
          id={midId}
          x1="28"
          y1="18"
          x2="28"
          y2="48"
          gradientUnits="userSpaceOnUse"
        >
          <Stop offset="0%" stopColor="#FFE066" />
          <Stop offset="55%" stopColor="#FF9500" />
          <Stop offset="100%" stopColor="#FF5500" />
        </SvgLinearGradient>
        <SvgLinearGradient
          id={coreId}
          x1="28"
          y1="29"
          x2="28"
          y2="46"
          gradientUnits="userSpaceOnUse"
        >
          <Stop offset="0%" stopColor="#FFFBE6" />
          <Stop offset="100%" stopColor="#FFD04D" />
        </SvgLinearGradient>
      </Defs>
      <Circle cx="44" cy="14" r="2.2" fill="#FF9500" opacity={0.85} />
      <Circle cx="13" cy="18" r="1.6" fill="#FFB800" opacity={0.75} />
      <Path
        d="M45 23l1.1 2.4 2.4 1.1-2.4 1.1-1.1 2.4-1.1-2.4-2.4-1.1 2.4-1.1L45 23z"
        fill="#FFB800"
      />
      <Path
        d="M29.8 6.5C30.4 14.2 38.2 18.8 40.9 26.8C43.1 33.4 40.3 41.8 34.4 45.8C30.4 48.5 24.4 48.8 20.1 46C13.7 41.9 11.9 33.1 15 26.2C16.3 23.3 18.4 20.9 20.4 18.9C20.2 21.6 21.1 23.7 22.8 24.6C21.6 17.7 24.9 11.1 29.8 6.5Z"
        fill={`url(#${outerId})`}
      />
      <Path
        d="M28.4 18.2C29.4 23.2 34.5 26.3 36.1 31.6C37.5 36.2 35.3 42.1 31.1 44.5C27.9 46.3 23.5 46.2 20.7 43.9C17.2 41 16.5 35.6 18.7 31.4C19.5 29.8 20.9 28.4 22.1 27.3C22 29.1 22.7 30.4 23.8 31C23.2 26.1 25.3 21.4 28.4 18.2Z"
        fill={`url(#${midId})`}
      />
      <Path
        d="M27.6 29.8C29.8 32.8 32.3 35.4 31.9 39.2C31.6 42.3 29.1 44.6 26.2 44.6C23.3 44.6 21.2 42.3 21.4 39.2C21.7 35.9 24.6 33.2 27.6 29.8Z"
        fill={`url(#${coreId})`}
      />
    </Svg>
  );
}

function SparklineBar({
  height,
  color,
  index,
  reducedMotion,
}: {
  height: number;
  color: string;
  index: number;
  reducedMotion: boolean;
}) {
  const progress = useRef(new Animated.Value(reducedMotion ? 1 : 0.15)).current;

  useEffect(() => {
    if (reducedMotion) {
      progress.setValue(1);
      return;
    }
    const anim = Animated.sequence([
      Animated.delay(index * 35),
      Animated.spring(progress, {
        toValue: 1,
        ...SPRING_GENTLE,
      }),
    ]);
    anim.start();
    return () => anim.stop();
  }, [index, progress, reducedMotion]);

  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [height / 2, 0],
  });

  return (
    <Animated.View
      style={[
        styles.sparklineBar,
        {
          height,
          backgroundColor: color,
          transform: [{ translateY }, { scaleY: progress }],
        },
      ]}
    />
  );
}

function FirstDictationCard({ dictatesInApp }: { dictatesInApp: boolean }) {
  const { palette, isDark } = useThemePalette();
  const emptyGradient = [palette.amberSurface, palette.surfacePrimary] as const;
  return (
    <View
      testID="dictation-analytics-empty"
      style={[styles.emptyCardShadow, !isDark && CARD_SHADOW]}
      className="mx-4 mt-3 bg-surface-primary"
    >
      <View style={[styles.emptyCardOuter, { borderColor: palette.amberBorder }]}>
        <LinearGradient
          colors={emptyGradient}
          locations={EMPTY_CARD_LOCATIONS}
          start={{ x: 0.5, y: 0 }}
          end={{ x: 0.5, y: 1 }}
          style={styles.emptyCardInner}
        >
          <View className="flex-row items-center gap-3">
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              className="shrink-0 items-center justify-center"
            >
              <StreakFlameIllustration size={44} />
            </View>
            <View className="min-w-0 flex-1">
              <Text
                accessibilityRole="header"
                className="text-[16px] font-bold tracking-tight text-label"
              >
                Say your first words
              </Text>
              <Text className="mt-0.5 text-xs leading-[17px] text-secondaryLabel">
                {dictatesInApp
                  ? 'Tap the mic above to dictate — your words and streak appear here.'
                  : 'Use the OpenWhispr keyboard in any app — your words and streak appear here.'}
              </Text>
            </View>
          </View>
        </LinearGradient>
      </View>
    </View>
  );
}

export interface DictationAnalyticsCarouselProps {
  transcripts: readonly Transcript[];
  /** True on platforms without the OpenWhispr keyboard, where dictation happens via the in-app mic. */
  dictatesInApp?: boolean;
  /** Hides the 0-dictation card (e.g. while KeyboardSetupCard is already on screen). */
  hideEmptyState?: boolean;
}

export const DictationAnalyticsCarousel = memo(function DictationAnalyticsCarousel({
  transcripts,
  dictatesInApp = false,
  hideEmptyState = false,
}: DictationAnalyticsCarouselProps) {
  const { palette, isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const { width: windowWidth } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [todayKey, setTodayKey] = useState(() => localDateKey(new Date()));
  const scrollRef = useRef<ScrollViewInstance>(null);
  const activeIndexRef = useRef(0);
  const programmaticTargetRef = useRef<number | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        const currentKey = localDateKey(new Date());
        setTodayKey((prev) => (prev === currentKey ? prev : currentKey));
      }
    });
    return () => subscription.remove();
  }, []);

  const stats = useMemo(
    () => computeDictationStats(transcripts, new Date()),
    // Recompute when transcripts change or the local calendar day rolls over on foreground.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transcripts, todayKey],
  );
  const maxDailyWords = useMemo(
    () => Math.max(1, ...stats.last7Days.map((day) => day.words)),
    [stats.last7Days],
  );

  const containerWidth = measuredWidth ?? Math.min(windowWidth, READABLE_CONTENT_MAX_WIDTH);
  const cardWidth = Math.max(0, containerWidth - HORIZONTAL_INSET * 2);
  const snapInterval = cardWidth + CARD_GAP;

  useEffect(() => {
    if (stats.totalDictations === 0) {
      activeIndexRef.current = 0;
      programmaticTargetRef.current = null;
      setActiveIndex(0);
      setMeasuredWidth(null);
    }
  }, [stats.totalDictations]);

  useEffect(() => {
    if (stats.totalDictations === 0 || snapInterval <= 0 || activeIndexRef.current === 0) return;
    programmaticTargetRef.current = activeIndexRef.current;
    scrollRef.current?.scrollTo({
      x: activeIndexRef.current * snapInterval,
      animated: false,
    });
  }, [snapInterval, stats.totalDictations]);

  if (stats.totalDictations === 0) {
    if (hideEmptyState) return null;
    return <FirstDictationCard dictatesInApp={dictatesInApp} />;
  }

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== measuredWidth) {
      setMeasuredWidth(nextWidth);
    }
  };

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (snapInterval <= 0) return;
    const offsetX = event.nativeEvent.contentOffset.x;
    const target = programmaticTargetRef.current;
    if (target !== null) {
      if (Math.abs(offsetX - target * snapInterval) < 2) {
        programmaticTargetRef.current = null;
      }
      return;
    }
    const nextIndex = Math.max(
      0,
      Math.min(SLIDE_LABELS.length - 1, Math.round(offsetX / snapInterval)),
    );
    if (nextIndex !== activeIndexRef.current) {
      activeIndexRef.current = nextIndex;
      setActiveIndex(nextIndex);
    }
  };

  const handleScrollBeginDrag = () => {
    programmaticTargetRef.current = null;
  };

  const handleMomentumScrollEnd = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    programmaticTargetRef.current = null;
    if (snapInterval <= 0) return;
    const nextIndex = Math.max(
      0,
      Math.min(
        SLIDE_LABELS.length - 1,
        Math.round(event.nativeEvent.contentOffset.x / snapInterval),
      ),
    );
    if (nextIndex !== activeIndexRef.current) {
      activeIndexRef.current = nextIndex;
      setActiveIndex(nextIndex);
    }
  };

  const scrollToSlide = (index: number) => {
    if (snapInterval <= 0 || index === activeIndexRef.current) return;
    activeIndexRef.current = index;
    programmaticTargetRef.current = index;
    setActiveIndex(index);
    safeHaptics('light');
    scrollRef.current?.scrollTo({ x: index * snapInterval, animated: true });
  };

  const cardStyle = [
    styles.card,
    {
      width: cardWidth,
      borderColor: palette.borderDefault,
      backgroundColor: palette.surfacePrimary,
    },
    !isDark && CARD_SHADOW,
  ];
  const trackBg = isDark ? 'rgba(69, 119, 233, 0.14)' : 'rgba(69, 119, 233, 0.10)';
  const barEmptyBg = isDark ? 'rgba(69, 119, 233, 0.20)' : 'rgba(69, 119, 233, 0.16)';
  const barActiveBg = isDark ? 'rgba(156, 190, 255, 0.40)' : 'rgba(69, 119, 233, 0.44)';
  const dotInactiveBg = isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.18)';
  const avgWordsLabel = formatWordsAvg(stats.averageWordsPerDictation);
  const wordsLast7DaysLabel = `${stats.wordsLast7Days.toLocaleString()} in the last 7 days`;
  const wordsAccessibilityLabel = `Total Words Dictated: ${stats.totalWords.toLocaleString()} total, ${wordsLast7DaysLabel}. Slide 1 of 3.`;
  const streakAccessibilityLabel = `Dictation Streak: ${formatDays(stats.currentStreakDays)} current, best ${formatDays(stats.longestStreakDays)}. Slide 2 of 3.`;
  const dictationsAccessibilityLabel = `Total dictations: ${stats.totalDictations.toLocaleString()} total, ${avgWordsLabel.toLowerCase()}, ${stats.dictationsToday.toLocaleString()} today so far. Slide 3 of 3.`;

  return (
    <View testID="dictation-analytics-carousel" onLayout={handleLayout} className="mt-1.5">
      <ScrollView
        ref={scrollRef}
        testID="dictation-analytics-scroll"
        horizontal
        showsHorizontalScrollIndicator={false}
        decelerationRate="fast"
        disableIntervalMomentum
        directionalLockEnabled
        snapToInterval={snapInterval > 0 ? snapInterval : undefined}
        snapToAlignment="start"
        onScroll={handleScroll}
        onScrollBeginDrag={handleScrollBeginDrag}
        onMomentumScrollEnd={handleMomentumScrollEnd}
        scrollEventThrottle={16}
        contentContainerStyle={styles.scrollContent}
      >
        <View
          testID="analytics-slide-words"
          accessible
          accessibilityLabel={wordsAccessibilityLabel}
          style={cardStyle}
          className="flex-row items-center justify-between gap-3 p-4"
        >
          <View className="min-w-0 flex-1">
            <View className="flex-row items-center gap-1.5">
              <SystemIcon name="text.alignleft" mdName="AlignLeft" size={13} color="brand" />
              <Text className="shrink text-xs font-semibold text-brand-text">
                Total Words Dictated
              </Text>
            </View>
            <Text
              testID="analytics-words-value"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              style={styles.metricValue}
              className="mt-1.5 text-[26px] font-bold tracking-tight text-label"
            >
              {stats.totalWords.toLocaleString()}
            </Text>
            <Text className="mt-0.5 text-xs text-secondaryLabel">{wordsLast7DaysLabel}</Text>
          </View>

          <View
            style={styles.sparklineRow}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            {stats.last7Days.map((day, index) => {
              const barHeight =
                day.words > 0
                  ? Math.max(
                      SPARKLINE_MIN_ACTIVE_HEIGHT,
                      Math.round((day.words / maxDailyWords) * SPARKLINE_MAX_HEIGHT),
                    )
                  : SPARKLINE_MIN_BAR_HEIGHT;
              const barColor = day.words === 0 ? barEmptyBg : day.isToday ? BRAND : barActiveBg;
              return (
                <View key={day.date} style={styles.sparklineColumn}>
                  <View style={[styles.sparklineTrack, { backgroundColor: trackBg }]}>
                    <SparklineBar
                      height={barHeight}
                      color={barColor}
                      index={index}
                      reducedMotion={reducedMotion}
                    />
                  </View>
                  <Text
                    maxFontSizeMultiplier={1.2}
                    style={styles.streakDayLetter}
                    className={
                      day.isToday
                        ? 'font-semibold text-secondaryLabel'
                        : 'font-semibold text-tertiaryLabel'
                    }
                  >
                    {day.dayLetter}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>

        <View
          testID="analytics-slide-streak"
          accessible
          accessibilityLabel={streakAccessibilityLabel}
          style={cardStyle}
          className="justify-between p-4"
        >
          <View className="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
            <View className="flex-row items-center gap-1.5">
              <SystemIcon name="flame.fill" mdName="Flame" size={13} color="amberSolid" />
              <Text className="text-xs font-semibold text-amber-text">Dictation Streak</Text>
            </View>
            <Text className="text-xs font-medium text-secondaryLabel">
              {`Best: ${formatDays(stats.longestStreakDays)}`}
            </Text>
          </View>

          <View className="mt-2 flex-row items-center justify-between gap-2">
            <Text
              testID="analytics-streak-value"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.72}
              style={styles.metricValue}
              className="min-w-0 flex-1 shrink text-[26px] font-bold tracking-tight text-label"
            >
              {formatDays(stats.currentStreakDays)}
            </Text>
            <View
              style={styles.streakRow}
              className="shrink-0"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              {stats.last7Days.map((day) => (
                <View key={day.date} className="items-center gap-1">
                  <View
                    style={[
                      styles.streakBubble,
                      {
                        backgroundColor: day.active
                          ? palette.amberSurface
                          : palette.surfaceTertiary,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.streakDot,
                        {
                          backgroundColor: day.active ? palette.amberSolid : palette.textTertiary,
                        },
                      ]}
                    />
                  </View>
                  <Text
                    maxFontSizeMultiplier={1.2}
                    style={styles.streakDayLetter}
                    className={
                      day.isToday
                        ? 'font-semibold text-secondaryLabel'
                        : 'font-semibold text-tertiaryLabel'
                    }
                  >
                    {day.dayLetter}
                  </Text>
                </View>
              ))}
            </View>
          </View>
        </View>

        <View
          testID="analytics-slide-dictations"
          accessible
          accessibilityLabel={dictationsAccessibilityLabel}
          style={cardStyle}
          className="flex-row items-center justify-between gap-3 p-4"
        >
          <View className="min-w-0 flex-1">
            <View className="flex-row items-center gap-1.5">
              <SystemIcon name="mic.fill" mdName="Mic" size={13} color="greenSolid" />
              <Text className="text-xs font-semibold text-green-text">Total dictations</Text>
            </View>
            <Text
              testID="analytics-dictations-value"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              style={styles.metricValue}
              className="mt-1.5 text-[26px] font-bold tracking-tight text-label"
            >
              {stats.totalDictations.toLocaleString()}
            </Text>
            <Text className="mt-0.5 text-xs text-secondaryLabel">{avgWordsLabel}</Text>
          </View>

          <View
            style={[
              styles.todayPill,
              { backgroundColor: palette.greenSurface, borderColor: palette.greenBorder },
            ]}
            className="shrink-0 items-end border px-3 py-2"
          >
            <Text
              testID="analytics-dictations-today"
              numberOfLines={1}
              style={styles.metricValue}
              className="text-sm font-bold text-green-text"
            >
              {stats.dictationsToday.toLocaleString()} today
            </Text>
            <Text style={styles.todayPillSub} className="text-secondaryLabel">
              so far
            </Text>
          </View>
        </View>
      </ScrollView>

      <View className="flex-row items-center justify-center">
        {SLIDE_LABELS.map((label, index) => {
          const isActive = index === activeIndex;
          return (
            <Pressable
              key={label}
              testID={`analytics-dot-${index}`}
              onPress={() => scrollToSlide(index)}
              accessibilityRole="button"
              accessibilityLabel={`Show ${label}`}
              accessibilityState={{ selected: isActive }}
              style={styles.dotTouchTarget}
            >
              <View
                style={[
                  styles.dot,
                  isActive
                    ? styles.dotActive
                    : [styles.dotInactive, { backgroundColor: dotInactiveBg }],
                ]}
              />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  emptyCardShadow: {
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
  },
  emptyCardOuter: {
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
    borderWidth: 1,
    overflow: 'hidden',
  },
  emptyCardInner: {
    borderRadius: CARD_RADIUS - 1,
    borderCurve: 'continuous',
    overflow: 'hidden',
    padding: 16,
  },
  scrollContent: {
    paddingHorizontal: HORIZONTAL_INSET,
    paddingTop: 6,
    paddingBottom: 10,
    gap: CARD_GAP,
  },
  card: {
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
    borderWidth: 1,
    minHeight: 102,
  },
  metricValue: {
    fontVariant: ['tabular-nums'],
  },
  sparklineRow: {
    flex: 1.15,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
    minWidth: 136,
    maxWidth: 184,
  },
  sparklineColumn: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
  },
  sparklineTrack: {
    width: '100%',
    height: SPARKLINE_MAX_HEIGHT,
    borderRadius: 4,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  sparklineBar: {
    width: '100%',
    borderRadius: 4,
  },
  streakRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  streakBubble: {
    width: 21,
    height: 21,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  streakDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  streakDayLetter: {
    fontSize: 10,
    lineHeight: 12,
  },
  todayPill: {
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  todayPillSub: {
    fontSize: 11,
    lineHeight: 14,
  },
  dotTouchTarget: {
    minWidth: 28,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: {
    height: 6,
    borderRadius: 3,
  },
  dotActive: {
    width: 16,
    backgroundColor: BRAND,
  },
  dotInactive: {
    width: 6,
  },
});
