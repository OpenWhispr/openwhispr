import { useEffect, useRef } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Path } from 'react-native-svg';
import Animated, {
  Easing,
  ZoomIn,
  useAnimatedProps,
  useAnimatedStyle,
  useFrameCallback,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { AndroidDictation } from '../../../modules/android-dictation/src';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { BubbleIcon, GLASS_GRADIENT, PulseRings, useOnboardingColors } from './kit';
import { makeStyles, themeFor } from '../ThemeProvider';
import { useOnboardingT } from './strings';

// The bubble itself (glass, badge, hold ring) keeps the real bubble's colours in both schemes
// (K7); only its ✕ follows the theme, as the real one's does.
const bubble = themeFor('light').tokens;

export type BubbleState = 'idle' | 'pulsing' | 'listening' | 'processing' | 'pasted';

/** How long a finger stays on the bubble before its menu opens (as the real bubble). */
export const HOLD_MS = 400;
const SIZE = 56;

/** The filled glyphs from the V3 board, in a 14-unit box. */
export const GLYPHS = {
  sparkle:
    'M7 0C7.525 4.025 9.975 6.475 14 7C9.975 7.525 7.525 9.975 7 14C6.475 9.975 4.025 7.525 0 7C4.025 6.475 6.475 4.025 7 0Z',
  globe:
    'M7 0C10.8661 0 14 3.1339 14 7C14 10.8661 10.8661 14 7 14C3.1339 14 0 10.8661 0 7C0 3.1339 3.1339 0 7 0ZM7 0.6125C8.7397 0.6125 10.15 3.4722 10.15 7C10.15 10.5278 8.7397 13.3875 7 13.3875C5.2603 13.3875 3.85 10.5278 3.85 7C3.85 3.4722 5.2603 0.6125 7 0.6125ZM7 0.9625C8.0632 0.9625 8.925 3.6655 8.925 7C8.925 10.3345 8.0632 13.0375 7 13.0375C5.9368 13.0375 5.075 10.3345 5.075 7C5.075 3.6655 5.9368 0.9625 7 0.9625ZM0.525 6.3875H13.475V7.6125H0.525V6.3875Z',
  pencil:
    'M9.2081 1.03356L12.9664 4.7919L4.3221 13.4362L0 14L0.56376 9.6779L9.2081 1.03356ZM10.2416 0L14 3.7584L13.3423 4.4161L9.5839 0.65772L10.2416 0Z',
  settings:
    'M5.929 1.963L6.047 0.217L7.953 0.217L8.071 1.963C8.688 2.094 9.276 2.337 9.805 2.681L11.122 1.529L12.471 2.878L11.319 4.195C11.663 4.724 11.906 5.312 12.037 5.929L13.783 6.047L13.783 7.953L12.037 8.071C11.906 8.688 11.663 9.276 11.319 9.805L12.471 11.122L11.122 12.471L9.805 11.319C9.276 11.663 8.688 11.906 8.071 12.037L7.953 13.783L6.047 13.783L5.929 12.037C5.312 11.906 4.724 11.663 4.195 11.319L2.878 12.471L1.529 11.122L2.681 9.805C2.337 9.276 2.094 8.688 1.963 8.071L0.217 7.953L0.217 6.047L1.963 5.929C2.094 5.312 2.337 4.724 2.681 4.195L1.529 2.878L2.878 1.529L4.195 2.681C4.724 2.337 5.312 2.094 5.929 1.963ZM7.000 4.650C8.298 4.650 9.350 5.702 9.350 7.000C9.350 8.298 8.298 9.350 7.000 9.350C5.702 9.350 4.650 8.298 4.650 7.000C4.650 5.702 5.702 4.650 7.000 4.650Z',
} as const;
export type GlyphName = keyof typeof GLYPHS;

export function Glyph({ name, size, color }: { name: GlyphName; size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 14 14">
      <Path d={GLYPHS[name]} fill={color} fillRule="evenodd" />
    </Svg>
  );
}

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/**
 * The practice bubble, drawn to match the real one (Variant 1): the app icon when idle; brand glass
 * with the logo's three bars following the voice while listening, and a ✕ beside it; three dots under
 * a turning rim arc while writing.
 * a ✓ once the words are in. Tapping the listening bubble stops and inserts. With [onHold], holding
 * fills a brand-blue ring (V3) and opens the menu after 400 ms, as on the real bubble; [onHoldStart]
 * and [onHoldCancel] let the screen say "Keep holding…" while the ring fills.
 */
export function PracticeBubble({
  state,
  badge,
  onPress,
  onStop,
  onCancel,
  onHold,
  onHoldStart,
  onHoldCancel,
}: {
  state: BubbleState;
  badge?: GlyphName;
  onPress: () => void;
  onStop: () => void;
  onCancel: () => void;
  onHold?: () => void;
  onHoldStart?: () => void;
  onHoldCancel?: () => void;
}) {
  const t = useOnboardingT();
  const b = useStyles();
  const colors = useOnboardingColors();
  const reduced = useReducedMotion();
  const press = useSharedValue(1);
  const ring = useSharedValue(0);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const pressStyle = useAnimatedStyle(() => ({ transform: [{ scale: press.value }] }));
  const circumference = Math.PI * (SIZE + 8);
  const trackProps = useAnimatedProps(() => ({ opacity: ring.value > 0 ? 1 : 0 }));
  const ringProps = useAnimatedProps(() => ({
    strokeDashoffset: circumference * (1 - ring.value),
    opacity: ring.value > 0 ? 1 : 0,
  }));

  if (state === 'pasted')
    return (
      <Animated.View
        entering={ZoomIn.duration(200)}
        style={b.disc}
        accessibilityLiveRegion="polite"
      >
        <LinearGradient
          colors={GLASS_GRADIENT}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={b.glass}
        >
          <SystemIcon name="checkmark" mdName="Check" size={24} color={bubble.onGlass} />
        </LinearGradient>
      </Animated.View>
    );

  if (state === 'listening' || state === 'processing')
    return (
      <View style={b.row}>
        {state === 'listening' ? (
          <Pressable
            cssInterop={false}
            accessibilityRole="button"
            accessibilityLabel={t('cancelLabel')}
            onPress={onCancel}
            hitSlop={8}
            style={b.cancel}
          >
            <SystemIcon name="xmark" mdName="X" size={14} color={colors.ink} />
          </Pressable>
        ) : null}
        <Pressable
          cssInterop={false}
          accessibilityRole="button"
          accessibilityLabel={state === 'listening' ? t('stopLabel') : t('hintWriting')}
          accessibilityLiveRegion="polite"
          onPress={state === 'listening' ? onStop : undefined}
          style={b.disc}
        >
          {state === 'listening' ? <Halo /> : null}
          <LinearGradient
            colors={GLASS_GRADIENT}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={b.glass}
          >
            {state === 'listening' ? <Bars still={reduced} /> : <Dots still={reduced} />}
          </LinearGradient>
          {badge ? (
            <View style={b.badge}>
              <Glyph name={badge} size={10} color={colors.brandMid} />
            </View>
          ) : null}
        </Pressable>
      </View>
    );

  const begin = () => {
    press.value = withTiming(0.94, { duration: 80 });
    if (!onHold) return;
    held.current = false;
    ring.value = 0;
    ring.value = withTiming(1, { duration: HOLD_MS, easing: Easing.linear });
    onHoldStart?.();
    timer.current = setTimeout(() => {
      held.current = true;
      timer.current = null;
      ring.value = 0;
      onHold();
    }, HOLD_MS);
  };
  const end = () => {
    press.value = withSpring(1, { damping: 14, stiffness: 300 });
    // Let go before the ring closed: no menu.
    if (timer.current) onHoldCancel?.();
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    ring.value = withTiming(0, { duration: 100 });
  };

  return (
    <Pressable
      cssInterop={false}
      accessibilityRole="button"
      accessibilityLabel={onHold ? t('bubbleHoldLabel') : t('bubbleLabel')}
      accessibilityActions={onHold ? [{ name: 'longpress' }] : undefined}
      onAccessibilityAction={(event) => {
        // TalkBack's double-tap-and-hold, so the menu step can be done without a timed hold.
        if (event.nativeEvent.actionName === 'longpress') onHold?.();
      }}
      onPressIn={begin}
      onPressOut={end}
      // A tap dictates on the lift; a hold that opened the menu doesn't.
      onPress={() => {
        if (!held.current) onPress();
      }}
      hitSlop={10}
      style={b.disc}
    >
      {state === 'pulsing' ? <PulseRings size={SIZE} /> : null}
      {onHold ? (
        <Svg width={SIZE + 12} height={SIZE + 12} style={b.ring} pointerEvents="none">
          <AnimatedCircle
            cx={(SIZE + 12) / 2}
            cy={(SIZE + 12) / 2}
            r={(SIZE + 8) / 2}
            stroke={bubble.selFill}
            strokeWidth={3}
            fill="none"
            animatedProps={trackProps}
          />
          <AnimatedCircle
            cx={(SIZE + 12) / 2}
            cy={(SIZE + 12) / 2}
            r={(SIZE + 8) / 2}
            stroke={colors.brandMid}
            strokeWidth={3}
            strokeLinecap="round"
            fill="none"
            strokeDasharray={circumference}
            animatedProps={ringProps}
            transform={`rotate(-90 ${(SIZE + 12) / 2} ${(SIZE + 12) / 2})`}
          />
        </Svg>
      ) : null}
      <Animated.View style={pressStyle}>
        <BubbleIcon size={SIZE} />
      </Animated.View>
    </Pressable>
  );
}

// A port of the real bubble's listening face (BubbleFace, BubblePolicy.bars): the logo's three bars,
// in dp for a 52 dp bubble, 5 wide and 10 apart, resting 9 / 20 / 9. Each bar rides its own phase of
// one wave that turns faster the louder the voice; the sides hear the voice 110 / 60 ms after the
// middle and glide; in silence the bars settle to the logo and breathe ±1 dp every 1.6 s.
// The level is the bubble's own VoiceMeter (startRecording(true)), read every 20 ms window.
const UNIT = SIZE / 52;
const BAR_WIDTH = 5 * UNIT;
const BAR_SPACING = 10 * UNIT;
const BAR_REST = [9, 20, 9];
const BAR_GROW = [15, 10, 15];
const BAR_SWAY = [0.45, 0.3, 0.45];
const WAVE_PHASES = [2.2, 0, 4.3];
const EASE_MS = [160, 70, 160];
const LAGS_MS = [110, 0, 60];
const BREATH_MS = 1600;
const WAVE_REST_HZ = 0.35;
const WAVE_VOICE_HZ = 1.1;
// Writing: each bar folds in place into a dot 1.15x its width, under a rim arc 0.58x its width.
const DOT_SIZE = BAR_WIDTH * 1.15;
const ARC_WIDTH = BAR_WIDTH * 0.58;

function useLevel() {
  const target = useSharedValue(0);
  useEffect(() => {
    const timer = setInterval(() => {
      try {
        target.value = AndroidDictation?.getRecordingLevel?.() ?? 0;
      } catch {
        target.value = 0;
      }
    }, 20);
    return () => clearInterval(timer);
  }, [target]);
  return target;
}

function Halo() {
  const b = useStyles();
  const level = useLevel();
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: withTiming(1 + 0.3 * level.value, { duration: 50 }) }],
  }));
  return <Animated.View pointerEvents="none" style={[b.halo, style]} />;
}

function Bars({ still }: { still: boolean }) {
  const b = useStyles();
  const target = useLevel();
  const heights = useSharedValue([...BAR_REST]);
  const heard = useSharedValue<number[]>([]);
  const wave = useSharedValue(0);
  useFrameCallback((frame) => {
    'worklet';
    const now = frame.timestamp;
    const dt = Math.min(100, frame.timeSincePreviousFrame ?? 16);
    const voice = Math.min(1, Math.max(0, target.value));
    const log = heard.value.concat(now, voice);
    while (log.length > 4 && log[0] < now - 200) log.splice(0, 2);
    heard.value = log;
    wave.value =
      (wave.value + (dt / 1000) * 2 * Math.PI * (WAVE_REST_HZ + WAVE_VOICE_HZ * voice)) %
      (2 * Math.PI);
    const heardAgo = (lag: number) => {
      let value = 0;
      for (let i = 0; i < log.length; i += 2) {
        if (log[i] <= now - lag) value = log[i + 1];
        else break;
      }
      return value;
    };
    const levels = LAGS_MS.map((lag) => (still ? 0 : lag === 0 ? voice : heardAgo(lag)));
    const breath = still
      ? 0
      : Math.sin((now * 2 * Math.PI) / BREATH_MS) * (1 - Math.max(...levels));
    heights.value = heights.value.map((height, i) => {
      const shape = 1 - (BAR_SWAY[i] * (1 - Math.sin(wave.value + WAVE_PHASES[i]))) / 2;
      const goal = BAR_REST[i] + BAR_GROW[i] * levels[i] * shape + breath;
      return height + (goal - height) * (1 - Math.exp(-dt / EASE_MS[i]));
    });
  });
  return (
    <View style={b.bars} accessible={false}>
      {[0, 1, 2].map((index) => (
        <Bar key={index} index={index} heights={heights} />
      ))}
    </View>
  );
}

function Bar({ index, heights }: { index: number; heights: SharedValue<number[]> }) {
  const b = useStyles();
  const style = useAnimatedStyle(() => ({ height: heights.value[index] * UNIT }));
  return <Animated.View style={[b.bar, style]} />;
}

// Writing: the three bars as dots rippling 900 ms a cycle, 120 ms apart, and a 70° rim arc that
// turns every 1.2 s, as on the real bubble.
function Dots({ still }: { still: boolean }) {
  const b = useStyles();
  const clock = useSharedValue(0);
  useFrameCallback((frame) => {
    if (!still) clock.value = frame.timeSinceFirstFrame;
  });
  const arcStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${((clock.value % 1200) / 1200) * 360 - 90}deg` }],
  }));
  const radius = SIZE / 2 - ARC_WIDTH;
  const circumference = 2 * Math.PI * radius;
  return (
    <>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, arcStyle]}>
        <Svg width={SIZE} height={SIZE}>
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={radius}
            stroke={bubble.onGlass}
            strokeOpacity={0.85}
            strokeWidth={ARC_WIDTH}
            strokeLinecap="round"
            strokeDasharray={`${(circumference * 70) / 360} ${circumference}`}
            fill="none"
          />
        </Svg>
      </Animated.View>
      <View style={b.dots} accessible={false}>
        {[0, 1, 2].map((index) => (
          <Dot key={index} index={index} clock={clock} />
        ))}
      </View>
    </>
  );
}

function Dot({ index, clock }: { index: number; clock: SharedValue<number> }) {
  const b = useStyles();
  const style = useAnimatedStyle(() => {
    const t = (((clock.value - index * 120) % 900) + 900) % 900;
    const lift = Math.max(0, Math.sin((t / 900) * 2 * Math.PI));
    return { transform: [{ translateY: -lift * SIZE * 0.06 }] };
  });
  return <Animated.View style={[b.dot, style]} />;
}

const useStyles = makeStyles((t) => ({
  row: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  disc: { width: 64, height: 64, alignItems: 'center', justifyContent: 'center' },
  glass: {
    width: SIZE,
    height: SIZE,
    borderRadius: SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  halo: {
    position: 'absolute',
    width: SIZE,
    height: SIZE,
    borderRadius: SIZE / 2,
    // The listening halo: the glass's top blue at 16%.
    backgroundColor: 'rgba(85,136,240,0.16)',
  },
  ring: { position: 'absolute' },
  cancel: {
    ...t.flat,
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    position: 'absolute',
    top: 2,
    right: 2,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: bubble.surface,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 2,
  },
  bars: { flexDirection: 'row', alignItems: 'center', gap: BAR_SPACING - BAR_WIDTH },
  bar: { width: BAR_WIDTH, borderRadius: BAR_WIDTH / 2, backgroundColor: bubble.onGlass },
  dots: { flexDirection: 'row', alignItems: 'center', gap: BAR_SPACING - DOT_SIZE },
  dot: {
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
    backgroundColor: bubble.onGlass,
  },
}));
