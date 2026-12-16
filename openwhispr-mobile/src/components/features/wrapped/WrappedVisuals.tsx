import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, TouchableOpacity, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { safeHaptics } from '@/lib/utils';

const PEAK_BAR_HEIGHTS = [42, 68, 86, 54, 78, 92, 62, 74, 96, 60, 82, 48] as const;
const SPARK_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
const EQ_BAR_COUNT = 5;
const PILL_HIT_SLOP = { top: 6, bottom: 6, left: 10, right: 10 };
const noop = () => undefined;

export function ShockwaveSparks({
  accent,
  triggerKey,
  reducedMotion,
}: {
  accent: string;
  triggerKey: number;
  reducedMotion: boolean;
}) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (triggerKey <= 0 || reducedMotion) return;
    progress.setValue(0);
    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: 620,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [progress, reducedMotion, triggerKey]);

  const nodes = useMemo(() => {
    const ringScale = progress.interpolate({ inputRange: [0, 1], outputRange: [0.2, 3.1] });
    const ringOpacity = progress.interpolate({
      inputRange: [0, 0.25, 1],
      outputRange: [0.85, 0.55, 0],
    });
    const sparkDist = progress.interpolate({ inputRange: [0, 1], outputRange: [0, 96] });
    const sparkScale = progress.interpolate({ inputRange: [0, 1], outputRange: [1.1, 0.2] });
    const sparkOpacity = progress.interpolate({
      inputRange: [0, 0.7, 1],
      outputRange: [1, 0.7, 0],
    });
    const sparks = SPARK_ANGLES.map((angle) => {
      const rad = (angle * Math.PI) / 180;
      return {
        angle,
        tx: Animated.multiply(sparkDist, Math.cos(rad)),
        ty: Animated.multiply(sparkDist, Math.sin(rad)),
      };
    });
    return { ringScale, ringOpacity, sparkScale, sparkOpacity, sparks };
  }, [progress]);

  if (triggerKey <= 0 || reducedMotion) return null;

  return (
    <View pointerEvents="none" style={styles.centerOverlay}>
      <Animated.View
        style={[
          styles.shockwaveRing,
          {
            borderColor: accent,
            opacity: nodes.ringOpacity,
            transform: [{ scale: nodes.ringScale }],
          },
        ]}
      />
      {nodes.sparks.map(({ angle, tx, ty }) => (
        <Animated.View
          key={angle}
          style={[
            styles.spark,
            {
              backgroundColor: accent,
              opacity: nodes.sparkOpacity,
              transform: [
                { translateX: tx },
                { translateY: ty },
                { rotate: `${angle + 90}deg` },
                { scale: nodes.sparkScale },
              ],
            },
          ]}
        />
      ))}
    </View>
  );
}

export function DrumrollStage({
  accent,
  darkText,
  reducedMotion,
  onReveal,
}: {
  accent: string;
  darkText: boolean;
  reducedMotion: boolean;
  onReveal: () => void;
}) {
  const rippleA = useRef(new Animated.Value(0)).current;
  const rippleB = useRef(new Animated.Value(0)).current;
  const wiggle = useRef(new Animated.Value(0)).current;
  const [eqValues] = useState(() =>
    Array.from({ length: EQ_BAR_COUNT }, () => new Animated.Value(0.45)),
  );

  useEffect(() => {
    if (reducedMotion) {
      rippleA.setValue(0);
      rippleB.setValue(0);
      wiggle.setValue(0);
      eqValues.forEach((v) => v.setValue(0.55));
      return;
    }
    const startRipple = (val: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(val, {
            toValue: 1,
            duration: 2400,
            easing: Easing.out(Easing.quad),
            useNativeDriver: true,
          }),
          Animated.timing(val, { toValue: 0, duration: 0, useNativeDriver: true }),
        ]),
      );

    const r1 = startRipple(rippleA, 0);
    const r2 = startRipple(rippleB, 1200);
    const wig = Animated.loop(
      Animated.sequence([
        Animated.timing(wiggle, { toValue: 1, duration: 240, useNativeDriver: true }),
        Animated.timing(wiggle, { toValue: -1, duration: 240, useNativeDriver: true }),
        Animated.timing(wiggle, { toValue: 0.5, duration: 180, useNativeDriver: true }),
        Animated.timing(wiggle, { toValue: 0, duration: 180, useNativeDriver: true }),
        Animated.delay(900),
      ]),
    );
    const eqLoops = eqValues.map((val, idx) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(idx * 110),
          Animated.timing(val, { toValue: 1, duration: 360, useNativeDriver: true }),
          Animated.timing(val, { toValue: 0.25, duration: 360, useNativeDriver: true }),
        ]),
      ),
    );

    r1.start();
    r2.start();
    wig.start();
    eqLoops.forEach((loop) => loop.start());

    return () => {
      r1.stop();
      r2.stop();
      wig.stop();
      eqLoops.forEach((loop) => loop.stop());
    };
  }, [eqValues, reducedMotion, rippleA, rippleB, wiggle]);

  const rippleAStyle = useMemo(
    () => ({
      opacity: rippleA.interpolate({ inputRange: [0, 1], outputRange: [0.68, 0] }),
      transform: [{ scale: rippleA.interpolate({ inputRange: [0, 1], outputRange: [0.85, 2.3] }) }],
    }),
    [rippleA],
  );
  const rippleBStyle = useMemo(
    () => ({
      opacity: rippleB.interpolate({ inputRange: [0, 1], outputRange: [0.68, 0] }),
      transform: [{ scale: rippleB.interpolate({ inputRange: [0, 1], outputRange: [0.85, 2.3] }) }],
    }),
    [rippleB],
  );
  const qRotate = useMemo(
    () => wiggle.interpolate({ inputRange: [-1, 1], outputRange: ['-10deg', '10deg'] }),
    [wiggle],
  );

  const inkColor = darkText ? '#FFFFFF' : '#111115';
  const orbBg = darkText ? styles.orbBgLight : styles.orbBgDark;

  return (
    <TouchableOpacity
      activeOpacity={0.9}
      onPress={onReveal}
      testID="wrapped-reveal-button"
      accessibilityRole="button"
      accessibilityLabel="Reveal Answer"
      style={styles.drumrollContainer}
    >
      <View testID="wrapped-drumroll" className="items-center justify-center gap-6">
        <View className="h-24 w-24 items-center justify-center">
          {!reducedMotion ? (
            <>
              <Animated.View
                pointerEvents="none"
                style={[styles.sonarRing, { borderColor: accent }, rippleAStyle]}
              />
              <Animated.View
                pointerEvents="none"
                style={[styles.sonarRing, { borderColor: accent }, rippleBStyle]}
              />
            </>
          ) : null}
          <Animated.View
            style={[
              styles.questionOrb,
              orbBg,
              {
                borderColor: accent,
                transform: [{ rotate: qRotate }],
              },
            ]}
          >
            <Text style={[styles.questionOrbText, { color: accent }]}>?</Text>
          </Animated.View>
        </View>

        <View style={[styles.revealPill, { backgroundColor: accent }]}>
          <Text style={[styles.revealPillText, { color: inkColor }]}>Reveal Answer</Text>
          <SystemIcon name="arrow.right" mdName="ArrowRight" size={15} color={inkColor} />
        </View>

        <View className="flex-row items-center gap-2 opacity-90">
          <View className="h-3.5 flex-row items-end gap-0.5">
            {eqValues.map((val, idx) => (
              <Animated.View
                key={idx}
                style={[
                  styles.eqBar,
                  {
                    backgroundColor: accent,
                    transform: [{ scaleY: val }],
                  },
                ]}
              />
            ))}
          </View>
          <Text style={[styles.drumrollText, darkText ? styles.textDark : styles.textLight]}>
            Drumroll please...
          </Text>
        </View>
      </View>
    </TouchableOpacity>
  );
}

export function PeakHourChart({
  accent,
  cardBg,
  cardBorder,
  reducedMotion,
}: {
  accent: string;
  cardBg: string;
  cardBorder: string;
  reducedMotion: boolean;
}) {
  const [barScales] = useState(() =>
    PEAK_BAR_HEIGHTS.map(() => new Animated.Value(reducedMotion ? 0.08 : 0.15)),
  );

  useEffect(() => {
    if (reducedMotion) {
      barScales.forEach((v) => v.setValue(0.08));
      return;
    }
    const animations = barScales.map((val, idx) => {
      const peakRatio = PEAK_BAR_HEIGHTS[idx] / 100;
      return Animated.sequence([
        Animated.delay(idx * 28),
        Animated.timing(val, { toValue: peakRatio, duration: 240, useNativeDriver: true }),
        Animated.timing(val, {
          toValue: Math.max(0.25, peakRatio * 0.55),
          duration: 220,
          useNativeDriver: true,
        }),
        Animated.timing(val, {
          toValue: Math.min(1, peakRatio * 1.05),
          duration: 220,
          useNativeDriver: true,
        }),
        Animated.timing(val, {
          toValue: 0.08,
          duration: 320,
          easing: Easing.bounce,
          useNativeDriver: true,
        }),
      ]);
    });
    const parallel = Animated.parallel(animations);
    parallel.start();
    const crashHapticTimer = setTimeout(() => {
      safeHaptics('medium');
    }, 900);
    return () => {
      parallel.stop();
      clearTimeout(crashHapticTimer);
    };
  }, [barScales, reducedMotion]);

  return (
    <View style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}>
      <View className="mb-2 flex-row items-center justify-between">
        <Text className="text-[11px] font-bold tracking-wider text-white/85">
          AD-PROFILE ACTIVITY LOG
        </Text>
        <Text style={[styles.chartEmptyTime, { color: accent }]}>--:--</Text>
      </View>
      <View className="h-20 flex-row items-end justify-between gap-1.5 border-b border-white/20 pb-1">
        {barScales.map((scaleY, idx) => (
          <View key={idx} className="h-full flex-1 justify-end">
            <Animated.View
              style={[
                styles.peakBar,
                {
                  backgroundColor: accent,
                  transform: [{ scaleY }],
                },
              ]}
            />
          </View>
        ))}
      </View>
      <View className="mt-2 flex-row justify-between">
        {['12AM', '6AM', '12PM', '6PM'].map((label) => (
          <Text key={label} className="text-[11px] font-semibold text-white/75">
            {label}
          </Text>
        ))}
      </View>
    </View>
  );
}

export function AuraGhostVisual({
  accent,
  reducedMotion,
}: {
  accent: string;
  reducedMotion: boolean;
}) {
  const bob = useRef(new Animated.Value(0)).current;
  const orbit = useRef(new Animated.Value(0)).current;
  const blink = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (reducedMotion) {
      bob.setValue(0);
      orbit.setValue(0);
      blink.setValue(1);
      return;
    }
    const bobLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(bob, {
          toValue: 1,
          duration: 1500,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(bob, {
          toValue: 0,
          duration: 1500,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    const orbitLoop = Animated.loop(
      Animated.timing(orbit, {
        toValue: 1,
        duration: 5400,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const blinkLoop = Animated.loop(
      Animated.sequence([
        Animated.delay(2400),
        Animated.timing(blink, { toValue: 0.15, duration: 90, useNativeDriver: true }),
        Animated.timing(blink, { toValue: 1, duration: 110, useNativeDriver: true }),
      ]),
    );
    bobLoop.start();
    orbitLoop.start();
    blinkLoop.start();
    return () => {
      bobLoop.stop();
      orbitLoop.stop();
      blinkLoop.stop();
    };
  }, [blink, bob, orbit, reducedMotion]);

  const translateY = useMemo(
    () => bob.interpolate({ inputRange: [0, 1], outputRange: [0, -10] }),
    [bob],
  );
  const orbitRotate = useMemo(
    () => orbit.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }),
    [orbit],
  );

  return (
    <View className="h-36 w-36 items-center justify-center self-center">
      <View style={[styles.auraHalo, { backgroundColor: accent }]} />
      <Animated.View
        pointerEvents="none"
        style={[styles.orbitTrack, { transform: [{ rotate: orbitRotate }] }]}
      >
        {!reducedMotion ? <View style={[styles.orbitDot, { backgroundColor: accent }]} /> : null}
      </Animated.View>
      <Animated.View style={[styles.ghostOrb, { transform: [{ translateY }] }]}>
        <View style={styles.ghostSvgWrap}>
          <Svg width={38} height={38} viewBox="0 0 24 24">
            <Path
              d="M12 2a8 8 0 0 0-8 8v12l3-3 2.5 2.5L12 19l2.5 2.5L17 19l3 3V10a8 8 0 0 0-8-8z"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
          <Animated.View style={[styles.ghostEyesRow, { transform: [{ scaleY: blink }] }]}>
            <View style={styles.ghostEye} />
            <View style={styles.ghostEye} />
          </Animated.View>
        </View>
        <Text
          className="mt-1 px-2 text-[10.5px] font-extrabold tracking-wider text-white"
          numberOfLines={1}
          adjustsFontSizeToFit
        >
          TOP 0.00%
        </Text>
      </Animated.View>
    </View>
  );
}

export function TwinVennVisual({
  twinLabel,
  twinIndex,
  cardBg,
  cardBorder,
  reducedMotion,
  onReroll,
}: {
  twinLabel: string;
  twinIndex: number;
  cardBg: string;
  cardBorder: string;
  reducedMotion: boolean;
  onReroll: () => void;
}) {
  const leftX = useRef(new Animated.Value(reducedMotion ? 0 : -42)).current;
  const rightX = useRef(new Animated.Value(reducedMotion ? 0 : 42)).current;
  const matchScale = useRef(new Animated.Value(reducedMotion ? 1 : 0.4)).current;
  const hasMountedRef = useRef(false);

  useEffect(() => {
    const isInitial = !hasMountedRef.current;
    hasMountedRef.current = true;

    if (reducedMotion) {
      leftX.setValue(0);
      rightX.setValue(0);
      matchScale.setValue(1);
      return;
    }

    leftX.setValue(isInitial ? -42 : 0);
    rightX.setValue(isInitial ? 42 : 16);
    matchScale.setValue(0.45);
    const anim = Animated.parallel([
      Animated.spring(leftX, { toValue: 0, friction: 6, tension: 85, useNativeDriver: true }),
      Animated.spring(rightX, { toValue: 0, friction: 6, tension: 85, useNativeDriver: true }),
      Animated.sequence([
        Animated.delay(isInitial ? 220 : 40),
        Animated.spring(matchScale, {
          toValue: 1,
          friction: 5,
          tension: 110,
          useNativeDriver: true,
        }),
      ]),
    ]);
    anim.start();
    const mergeHapticTimer = setTimeout(
      () => {
        safeHaptics(isInitial ? 'success' : 'light');
      },
      isInitial ? 260 : 110,
    );
    return () => {
      anim.stop();
      clearTimeout(mergeHapticTimer);
    };
  }, [leftX, matchScale, reducedMotion, rightX, twinIndex]);

  return (
    <Pressable
      accessible={false}
      focusable={false}
      onPress={noop}
      style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
    >
      <View style={styles.twinVennRow}>
        <Animated.View
          style={[styles.twinCircle, styles.twinLeftCircle, { transform: [{ translateX: leftX }] }]}
        >
          <Text className="text-lg font-black text-white">?</Text>
          <Text className="px-1 text-center text-[10px] font-bold text-white/90" numberOfLines={2}>
            You
          </Text>
        </Animated.View>
        <Animated.View
          style={[
            styles.twinCircle,
            styles.twinRightCircle,
            { transform: [{ translateX: rightX }] },
          ]}
        >
          <Text className="text-lg font-black text-[#38F2D6]">?</Text>
          <Text className="px-1 text-center text-[10px] font-bold text-[#38F2D6]" numberOfLines={2}>
            {twinLabel}
          </Text>
        </Animated.View>
        <Animated.View style={[styles.matchBadge, { transform: [{ scale: matchScale }] }]}>
          <Text className="text-[11px] font-black tracking-wider text-[#D8FF4E]">100% MATCH</Text>
        </Animated.View>
      </View>
      <TouchableOpacity
        activeOpacity={0.82}
        onPress={onReroll}
        hitSlop={PILL_HIT_SLOP}
        testID="wrapped-twin-reroll"
        accessibilityRole="button"
        accessibilityLabel="Meet another twin"
        style={styles.darkActionPill}
      >
        <Text style={styles.darkActionText}>Meet another twin</Text>
      </TouchableOpacity>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  surfaceCard: {
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1.5,
    padding: 16,
  },
  centerOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shockwaveRing: {
    position: 'absolute',
    width: 90,
    height: 90,
    borderRadius: 45,
    borderWidth: 5,
  },
  spark: {
    position: 'absolute',
    width: 6,
    height: 16,
    borderRadius: 999,
  },
  drumrollContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbBgLight: {
    backgroundColor: 'rgba(0, 0, 0, 0.08)',
  },
  orbBgDark: {
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
  },
  sonarRing: {
    position: 'absolute',
    width: 78,
    height: 78,
    borderRadius: 39,
    borderWidth: 2,
  },
  questionOrb: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 2,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  questionOrbText: {
    fontSize: 30,
    fontWeight: '900',
  },
  revealPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  revealPillText: {
    fontSize: 15,
    fontWeight: '900',
    letterSpacing: -0.2,
  },
  eqBar: {
    width: 4,
    height: 14,
    borderRadius: 2,
    transformOrigin: 'bottom',
  },
  drumrollText: {
    fontSize: 12,
    fontWeight: '600',
  },
  textDark: {
    color: '#111115',
  },
  textLight: {
    color: '#FFFFFF',
  },
  chartEmptyTime: {
    fontSize: 12,
    fontWeight: '800',
  },
  peakBar: {
    height: 64,
    borderTopLeftRadius: 4,
    borderTopRightRadius: 4,
    transformOrigin: 'bottom',
  },
  auraHalo: {
    position: 'absolute',
    width: 136,
    height: 136,
    borderRadius: 68,
    opacity: 0.25,
  },
  orbitTrack: {
    position: 'absolute',
    width: 126,
    height: 126,
    borderRadius: 63,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    alignItems: 'center',
  },
  orbitDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: -5,
  },
  ghostOrb: {
    width: 104,
    height: 104,
    borderRadius: 52,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
    backgroundColor: 'rgba(15, 18, 28, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostSvgWrap: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostEyesRow: {
    position: 'absolute',
    top: 14,
    flexDirection: 'row',
    gap: 8,
  },
  ghostEye: {
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#FFFFFF',
  },
  twinVennRow: {
    height: 104,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  twinCircle: {
    width: 86,
    height: 86,
    borderRadius: 43,
    borderWidth: 2,
    borderColor: 'rgba(17, 17, 21, 0.24)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  twinLeftCircle: {
    backgroundColor: '#2056DF',
    marginRight: -10,
  },
  twinRightCircle: {
    backgroundColor: '#111115',
    marginLeft: -10,
  },
  matchBadge: {
    position: 'absolute',
    bottom: -2,
    borderRadius: 999,
    backgroundColor: '#111115',
    paddingHorizontal: 12,
    paddingVertical: 3,
  },
  darkActionPill: {
    marginTop: 12,
    alignSelf: 'center',
    borderRadius: 999,
    backgroundColor: '#111115',
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  darkActionText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },
});
