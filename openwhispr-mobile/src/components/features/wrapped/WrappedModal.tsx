import { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, Pressable, Share, StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Clipboard from 'expo-clipboard';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { safeHaptics } from '@/lib/utils';
import { WrappedBrandTile } from './WrappedBanner';
import {
  MOBILE_WRAPPED_SLIDES,
  WRAPPED_FAKE_TWINS,
  WRAPPED_FAKE_WORDS,
  WRAPPED_SHARE_MESSAGE,
  WRAPPED_SUMMARY_STATS,
  type MobileWrappedSlide,
} from './wrappedSlides';

interface WrappedModalProps {
  visible: boolean;
  onClose: () => void;
}

const PEAK_BAR_HEIGHTS = [42, 68, 86, 54, 78, 92, 62, 74, 96, 60, 82, 48] as const;
const REDACTED_BLOCKS = ['████████', '██████', '██████████', '█████'] as const;
const CIPHER_FLASH = ['0x4F 0x57', '0x00 0xFF', '0xDE 0xAD', '0x00 0x00'] as const;
const SPARK_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
const PLOT_TWIST_ODOMETER = ['9.4 GB', '2.1 GB', '418 MB', '64 MB', '890 KB', '14 KB'] as const;
const EQ_BAR_COUNT = 5;

function ShockwaveSparks({ accent, triggerKey }: { accent: string; triggerKey: number }) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (triggerKey <= 0) return;
    progress.setValue(0);
    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: 620,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [progress, triggerKey]);

  if (triggerKey <= 0) return null;

  const ringScale = progress.interpolate({ inputRange: [0, 1], outputRange: [0.2, 3.1] });
  const ringOpacity = progress.interpolate({
    inputRange: [0, 0.25, 1],
    outputRange: [0.85, 0.55, 0],
  });
  const sparkDist = progress.interpolate({ inputRange: [0, 1], outputRange: [0, 96] });
  const sparkScale = progress.interpolate({ inputRange: [0, 1], outputRange: [1.1, 0.2] });
  const sparkOpacity = progress.interpolate({ inputRange: [0, 0.7, 1], outputRange: [1, 0.7, 0] });

  return (
    <View pointerEvents="none" style={styles.centerOverlay}>
      <Animated.View
        style={[
          styles.shockwaveRing,
          {
            borderColor: accent,
            opacity: ringOpacity,
            transform: [{ scale: ringScale }],
          },
        ]}
      />
      {SPARK_ANGLES.map((angle) => {
        const rad = (angle * Math.PI) / 180;
        const tx = Animated.multiply(sparkDist, Math.cos(rad));
        const ty = Animated.multiply(sparkDist, Math.sin(rad));
        return (
          <Animated.View
            key={angle}
            style={[
              styles.spark,
              {
                backgroundColor: accent,
                opacity: sparkOpacity,
                transform: [
                  { translateX: tx },
                  { translateY: ty },
                  { rotate: `${angle + 90}deg` },
                  { scale: sparkScale },
                ],
              },
            ]}
          />
        );
      })}
    </View>
  );
}

function DrumrollStage({
  accent,
  darkText,
  onReveal,
}: {
  accent: string;
  darkText: boolean;
  onReveal: () => void;
}) {
  const rippleA = useRef(new Animated.Value(0)).current;
  const rippleB = useRef(new Animated.Value(0)).current;
  const wiggle = useRef(new Animated.Value(0)).current;
  const eqValues = useRef(
    Array.from({ length: EQ_BAR_COUNT }, () => new Animated.Value(0.3)),
  ).current;

  useEffect(() => {
    const startRipple = (val: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(val, {
            toValue: 1,
            duration: 1600,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }),
          Animated.timing(val, { toValue: 0, duration: 0, useNativeDriver: true }),
        ]),
      );

    const r1 = startRipple(rippleA, 0);
    const r2 = startRipple(rippleB, 800);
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
  }, [eqValues, rippleA, rippleB, wiggle]);

  const makeRippleStyle = (val: Animated.Value) => ({
    opacity: val.interpolate({ inputRange: [0, 1], outputRange: [0.68, 0] }),
    transform: [{ scale: val.interpolate({ inputRange: [0, 1], outputRange: [0.85, 2.3] }) }],
  });

  const qRotate = wiggle.interpolate({ inputRange: [-1, 1], outputRange: ['-10deg', '10deg'] });

  return (
    <Pressable
      onPress={onReveal}
      testID="wrapped-drumroll"
      accessibilityRole="button"
      accessibilityLabel="Reveal Answer"
      className="flex-1 items-center justify-center gap-6"
    >
      <View className="h-24 w-24 items-center justify-center">
        <Animated.View
          pointerEvents="none"
          style={[styles.sonarRing, { borderColor: accent }, makeRippleStyle(rippleA)]}
        />
        <Animated.View
          pointerEvents="none"
          style={[styles.sonarRing, { borderColor: accent }, makeRippleStyle(rippleB)]}
        />
        <Animated.View
          style={[
            styles.questionOrb,
            {
              borderColor: accent,
              backgroundColor: darkText ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.09)',
              transform: [{ rotate: qRotate }],
            },
          ]}
        >
          <Text style={[styles.questionOrbText, { color: accent }]}>?</Text>
        </Animated.View>
      </View>

      <Pressable
        onPress={onReveal}
        testID="wrapped-reveal-button"
        accessibilityRole="button"
        accessibilityLabel="Reveal Answer"
        style={({ pressed }) => [
          styles.revealPill,
          {
            backgroundColor: accent,
            transform: [{ scale: pressed ? 0.95 : 1 }],
          },
        ]}
      >
        <Text style={[styles.revealPillText, { color: darkText ? '#FFFFFF' : '#111115' }]}>
          Reveal Answer
        </Text>
        <SystemIcon
          name="arrow.right"
          mdName="ArrowRight"
          size={15}
          color={darkText ? '#FFFFFF' : '#111115'}
        />
      </Pressable>

      <View className="flex-row items-center gap-2 opacity-75">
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
        <Text
          style={{
            color: darkText ? '#111115' : '#FFFFFF',
            fontSize: 12,
            fontWeight: '600',
          }}
        >
          Drumroll please...
        </Text>
      </View>
    </Pressable>
  );
}

function PeakHourChart({
  accent,
  cardBg,
  cardBorder,
}: {
  accent: string;
  cardBg: string;
  cardBorder: string;
}) {
  const barScales = useRef(PEAK_BAR_HEIGHTS.map(() => new Animated.Value(0.15))).current;

  useEffect(() => {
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
    return () => parallel.stop();
  }, [barScales]);

  return (
    <View style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}>
      <View className="mb-2 flex-row items-center justify-between">
        <Text className="text-[11px] font-bold tracking-wider text-white/80">
          CLOUD ACTIVITY LOG
        </Text>
        <Text style={{ color: accent, fontSize: 12, fontWeight: '800' }}>--:--</Text>
      </View>
      <View className="h-20 flex-row items-end justify-between gap-1.5 border-b border-white/20 pb-1">
        {barScales.map((scaleY, idx) => (
          <View key={idx} className="h-full flex-1 justify-end">
            <Animated.View
              style={{
                height: 64,
                borderTopLeftRadius: 4,
                borderTopRightRadius: 4,
                backgroundColor: accent,
                transform: [{ scaleY }],
              }}
            />
          </View>
        ))}
      </View>
      <View className="mt-2 flex-row justify-between">
        {['12AM', '6AM', '12PM', '6PM'].map((label) => (
          <Text key={label} className="text-[11px] font-semibold text-white/65">
            {label}
          </Text>
        ))}
      </View>
    </View>
  );
}

function AuraGhostVisual({ accent }: { accent: string }) {
  const bob = useRef(new Animated.Value(0)).current;
  const orbit = useRef(new Animated.Value(0)).current;
  const blink = useRef(new Animated.Value(1)).current;

  useEffect(() => {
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
  }, [blink, bob, orbit]);

  const translateY = bob.interpolate({ inputRange: [0, 1], outputRange: [0, -10] });
  const orbitRotate = orbit.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });

  return (
    <View className="h-36 w-36 items-center justify-center self-center">
      <View style={[styles.auraHalo, { backgroundColor: accent, opacity: 0.25 }]} />
      <Animated.View
        pointerEvents="none"
        style={[styles.orbitTrack, { transform: [{ rotate: orbitRotate }] }]}
      >
        <View style={[styles.orbitDot, { backgroundColor: accent }]} />
      </Animated.View>
      <Animated.View style={[styles.ghostOrb, { transform: [{ translateY }] }]}>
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
        <Text className="mt-1 text-[11px] font-extrabold tracking-wider text-white">TOP 0.00%</Text>
      </Animated.View>
    </View>
  );
}

function TwinVennVisual({
  twinLabel,
  twinIndex,
  cardBg,
  cardBorder,
  onReroll,
}: {
  twinLabel: string;
  twinIndex: number;
  cardBg: string;
  cardBorder: string;
  onReroll: () => void;
}) {
  const leftX = useRef(new Animated.Value(-42)).current;
  const rightX = useRef(new Animated.Value(42)).current;
  const matchScale = useRef(new Animated.Value(0.4)).current;

  useEffect(() => {
    leftX.setValue(twinIndex === 0 ? -42 : 0);
    rightX.setValue(twinIndex === 0 ? 42 : 16);
    matchScale.setValue(0.45);
    const anim = Animated.parallel([
      Animated.spring(leftX, { toValue: 0, friction: 6, tension: 85, useNativeDriver: true }),
      Animated.spring(rightX, { toValue: 0, friction: 6, tension: 85, useNativeDriver: true }),
      Animated.sequence([
        Animated.delay(twinIndex === 0 ? 220 : 40),
        Animated.spring(matchScale, {
          toValue: 1,
          friction: 5,
          tension: 110,
          useNativeDriver: true,
        }),
      ]),
    ]);
    anim.start();
    return () => anim.stop();
  }, [leftX, matchScale, rightX, twinIndex]);

  return (
    <View style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}>
      <View className="h-24 flex-row items-center justify-center">
        <Animated.View
          style={[
            styles.twinCircle,
            { backgroundColor: '#2056DF', marginRight: -14, transform: [{ translateX: leftX }] },
          ]}
        >
          <Text className="text-lg font-black text-white">?</Text>
          <Text className="text-[10px] font-bold text-white/85">You</Text>
        </Animated.View>
        <Animated.View
          style={[
            styles.twinCircle,
            { backgroundColor: '#111115', marginLeft: -14, transform: [{ translateX: rightX }] },
          ]}
        >
          <Text className="text-lg font-black text-[#38F2D6]">?</Text>
          <Text className="px-1 text-[10px] font-bold text-[#38F2D6]" numberOfLines={1}>
            {twinLabel}
          </Text>
        </Animated.View>
        <Animated.View style={[styles.matchBadge, { transform: [{ scale: matchScale }] }]}>
          <Text className="text-[11px] font-black tracking-wider text-[#D8FF4E]">100% MATCH</Text>
        </Animated.View>
      </View>
      <Pressable
        onPress={onReroll}
        testID="wrapped-twin-reroll"
        accessibilityRole="button"
        accessibilityLabel="Meet another twin"
        style={({ pressed }) => [
          styles.darkActionPill,
          { transform: [{ scale: pressed ? 0.96 : 1 }] },
        ]}
      >
        <Text className="text-xs font-bold text-white">Meet another twin</Text>
      </Pressable>
    </View>
  );
}

export function WrappedModal({ visible, onClose }: WrappedModalProps) {
  const [slideIndex, setSlideIndex] = useState(0);
  const [revealed, setRevealed] = useState(true);
  const [burstKey, setBurstKey] = useState(0);
  const [guessIndex, setGuessIndex] = useState(-1);
  const [rouletteWord, setRouletteWord] = useState<string | null>(null);
  const [decryptAttempts, setDecryptAttempts] = useState(0);
  const [decrypting, setDecrypting] = useState(false);
  const [twinIndex, setTwinIndex] = useState(0);
  const [rollingStat, setRollingStat] = useState<string | null>(null);
  const [shareStatus, setShareStatus] = useState<'copied' | 'shared' | null>(null);

  const heroScale = useRef(new Animated.Value(1)).current;
  const heroOpacity = useRef(new Animated.Value(1)).current;
  const bgSpin = useRef(new Animated.Value(0)).current;
  const bgWave = useRef(new Animated.Value(0)).current;
  const vaultShake = useRef(new Animated.Value(0)).current;
  const stampScale = useRef(new Animated.Value(1)).current;
  const decryptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const slide: MobileWrappedSlide = MOBILE_WRAPPED_SLIDES[slideIndex];
  const palette = slide.palette;
  const isWaitingReveal = !slide.isCover && !revealed;

  const resetSlideGags = useCallback(() => {
    setGuessIndex(-1);
    setRouletteWord(null);
    setDecryptAttempts(0);
    setDecrypting(false);
    setTwinIndex(0);
    setRollingStat(null);
    setShareStatus(null);
  }, []);

  const triggerHeroSpring = useCallback(() => {
    heroScale.setValue(0.84);
    heroOpacity.setValue(0);
    Animated.parallel([
      Animated.spring(heroScale, {
        toValue: 1,
        friction: 6,
        tension: 95,
        useNativeDriver: true,
      }),
      Animated.timing(heroOpacity, {
        toValue: 1,
        duration: 280,
        useNativeDriver: true,
      }),
    ]).start();
  }, [heroOpacity, heroScale]);

  const revealNow = useCallback(() => {
    safeHaptics('medium');
    setRevealed(true);
    setBurstKey((prev) => prev + 1);
    triggerHeroSpring();
  }, [triggerHeroSpring]);

  const goToSlide = useCallback(
    (nextIndex: number, startRevealed: boolean) => {
      const clamped = Math.max(0, Math.min(MOBILE_WRAPPED_SLIDES.length - 1, nextIndex));
      resetSlideGags();
      setSlideIndex(clamped);
      const shouldReveal = startRevealed || Boolean(MOBILE_WRAPPED_SLIDES[clamped].isCover);
      setRevealed(shouldReveal);
      if (shouldReveal) triggerHeroSpring();
    },
    [resetSlideGags, triggerHeroSpring],
  );

  const advance = useCallback(() => {
    if (!slide.isCover && !revealed) {
      revealNow();
      return;
    }
    if (slideIndex < MOBILE_WRAPPED_SLIDES.length - 1) {
      safeHaptics('selection');
      goToSlide(slideIndex + 1, false);
    }
  }, [goToSlide, revealNow, revealed, slide.isCover, slideIndex]);

  const goBack = useCallback(() => {
    if (slideIndex > 0) {
      safeHaptics('light');
      goToSlide(slideIndex - 1, true);
    }
  }, [goToSlide, slideIndex]);

  const replay = useCallback(() => {
    safeHaptics('selection');
    goToSlide(0, true);
  }, [goToSlide]);

  // Reset when opened
  useEffect(() => {
    if (!visible) return;
    setSlideIndex(0);
    setRevealed(true);
    setBurstKey(0);
    resetSlideGags();
    triggerHeroSpring();
  }, [resetSlideGags, triggerHeroSpring, visible]);

  // Ambient graphic background loops
  useEffect(() => {
    if (!visible) return;
    const spinLoop = Animated.loop(
      Animated.timing(bgSpin, {
        toValue: 1,
        duration: 22000,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const waveLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(bgWave, {
          toValue: 1,
          duration: 3200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(bgWave, {
          toValue: 0,
          duration: 3200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    spinLoop.start();
    waveLoop.start();
    return () => {
      spinLoop.stop();
      waveLoop.stop();
    };
  }, [bgSpin, bgWave, visible]);

  useEffect(() => {
    return () => {
      if (decryptTimerRef.current !== null) clearTimeout(decryptTimerRef.current);
    };
  }, []);

  // Slide 2 (Top Word): Slot-machine word roulette on reveal
  useEffect(() => {
    if (!visible || slide.id !== 'topWord' || !revealed || guessIndex >= 0) return;
    const steps = [0, 2, 1, 3, 4];
    const delays = [0, 75, 160, 265, 390];
    const timers = steps.map((wordIdx, i) =>
      setTimeout(() => setRouletteWord(WRAPPED_FAKE_WORDS[wordIdx]), delays[i]),
    );
    timers.push(setTimeout(() => setRouletteWord(null), 540));
    return () => timers.forEach((id) => clearTimeout(id));
  }, [guessIndex, revealed, slide.id, visible]);

  // Slide 7 (Plot Twist): High-speed odometer crash to 0 KB
  useEffect(() => {
    if (!visible || slide.id !== 'plotTwist' || !revealed) return;
    const delays = [0, 65, 140, 225, 325, 440];
    const timers = PLOT_TWIST_ODOMETER.map((step, idx) =>
      setTimeout(() => setRollingStat(step), delays[idx]),
    );
    timers.push(
      setTimeout(() => {
        setRollingStat(null);
        safeHaptics('success');
        setBurstKey((prev) => prev + 1);
      }, 575),
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [revealed, slide.id, visible]);

  const handleDecrypt = useCallback(() => {
    safeHaptics('error');
    setDecrypting(true);
    setDecryptAttempts((prev) => prev + 1);
    vaultShake.setValue(0);
    stampScale.setValue(1.9);
    Animated.parallel([
      Animated.sequence([
        Animated.timing(vaultShake, { toValue: -9, duration: 55, useNativeDriver: true }),
        Animated.timing(vaultShake, { toValue: 9, duration: 55, useNativeDriver: true }),
        Animated.timing(vaultShake, { toValue: -6, duration: 55, useNativeDriver: true }),
        Animated.timing(vaultShake, { toValue: 5, duration: 55, useNativeDriver: true }),
        Animated.timing(vaultShake, { toValue: 0, duration: 55, useNativeDriver: true }),
      ]),
      Animated.spring(stampScale, { toValue: 1, friction: 5, tension: 120, useNativeDriver: true }),
    ]).start();
    if (decryptTimerRef.current !== null) clearTimeout(decryptTimerRef.current);
    decryptTimerRef.current = setTimeout(() => setDecrypting(false), 260);
  }, [stampScale, vaultShake]);

  const handleShare = useCallback(async () => {
    safeHaptics('selection');
    try {
      const result = await Share.share({ message: WRAPPED_SHARE_MESSAGE });
      if (result.action === Share.sharedAction) setShareStatus('shared');
    } catch {
      // User dismissed share sheet or share unavailable.
    }
  }, []);

  const handleCopyCaption = useCallback(async () => {
    await Clipboard.setStringAsync(WRAPPED_SHARE_MESSAGE);
    safeHaptics('success');
    setShareStatus('copied');
  }, []);

  const cardBg = palette.darkText ? 'rgba(17, 17, 21, 0.09)' : 'rgba(0, 0, 0, 0.28)';
  const cardBorder = palette.darkText ? 'rgba(17, 17, 21, 0.18)' : 'rgba(255, 255, 255, 0.18)';
  const starRotate = bgSpin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  const waveShift = bgWave.interpolate({ inputRange: [0, 1], outputRange: [0, -14] });

  const renderAnswerHero = () => {
    const answerBlock = (centered = false) => (
      <View style={centered ? styles.centeredTextGroup : styles.textGroup}>
        {slide.answerHeadline ? (
          <Text
            testID={`wrapped-answer-${slide.id}`}
            style={[
              styles.answerHeadline,
              centered && styles.textCenter,
              { color: palette.darkText ? '#111115' : palette.accent },
            ]}
          >
            {slide.answerHeadline}
          </Text>
        ) : null}
        <Text style={[styles.subcopy, centered && styles.textCenter, { color: palette.muted }]}>
          {slide.sub}
        </Text>
      </View>
    );

    switch (slide.id) {
      case 'cover':
        return (
          <View className="items-center gap-5">
            <View className="h-32 w-32 items-center justify-center">
              <Animated.View
                style={[
                  styles.coverDashedRing,
                  { borderColor: palette.accent, transform: [{ rotate: starRotate }] },
                ]}
              />
              <WrappedBrandTile size={76} />
            </View>
            <View className="items-center gap-3 px-2">
              <Text style={[styles.coverTitle, { color: palette.text }]}>{slide.question}</Text>
              <Text style={[styles.subcopy, styles.textCenter, { color: palette.muted }]}>
                {slide.sub}
              </Text>
            </View>
          </View>
        );

      case 'topWord': {
        const showingGuess = guessIndex >= 0;
        const displayWord = showingGuess
          ? WRAPPED_FAKE_WORDS[guessIndex % WRAPPED_FAKE_WORDS.length]
          : (rouletteWord ?? '?????');
        return (
          <View className="gap-5">
            {answerBlock(false)}
            <View
              style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
            >
              <Text className="mb-1 text-center text-[11px] font-bold tracking-widest text-white/70 uppercase">
                {showingGuess ? 'Wild guess (still wrong)' : 'Server result'}
              </Text>
              <Text
                testID="wrapped-top-word-value"
                style={[styles.bigMonoValue, { color: palette.accent }]}
              >
                {displayWord}
              </Text>
              <Pressable
                onPress={() => {
                  safeHaptics('selection');
                  setRouletteWord(null);
                  setGuessIndex((prev) => (prev + 1) % WRAPPED_FAKE_WORDS.length);
                }}
                testID="wrapped-guess-button"
                accessibilityRole="button"
                accessibilityLabel={showingGuess ? 'Guess again' : 'Take a wild guess'}
                style={({ pressed }) => [
                  styles.glassActionPill,
                  { transform: [{ scale: pressed ? 0.96 : 1 }] },
                ]}
              >
                <Text className="text-xs font-bold text-white">
                  {showingGuess ? 'Guess again' : 'Take a wild guess'}
                </Text>
              </Pressable>
            </View>
          </View>
        );
      }

      case 'peakHour':
        return (
          <View className="gap-5">
            {answerBlock(false)}
            <PeakHourChart accent={palette.accent} cardBg={cardBg} cardBorder={cardBorder} />
          </View>
        );

      case 'aura':
        return (
          <View className="items-center gap-5">
            <AuraGhostVisual accent={palette.accent} />
            {answerBlock(true)}
          </View>
        );

      case 'meetingTopic':
        return (
          <View className="gap-5">
            {answerBlock(false)}
            <Animated.View
              style={[
                styles.surfaceCard,
                {
                  backgroundColor: cardBg,
                  borderColor: cardBorder,
                  transform: [{ translateX: vaultShake }],
                },
              ]}
            >
              <View className="mb-3 flex-row flex-wrap justify-center gap-1.5">
                {REDACTED_BLOCKS.map((block, index) => (
                  <View
                    key={index}
                    style={[
                      styles.redactedChip,
                      decrypting && { borderColor: 'rgba(255, 244, 184, 0.7)' },
                    ]}
                  >
                    <Text
                      style={{
                        color: decrypting ? '#FFF4B8' : 'rgba(255, 255, 255, 0.35)',
                        fontSize: 12,
                        fontWeight: '700',
                      }}
                    >
                      {decrypting ? CIPHER_FLASH[index] : block}
                    </Text>
                  </View>
                ))}
              </View>
              {decryptAttempts > 0 ? (
                <Animated.View
                  style={[
                    styles.deniedStamp,
                    { transform: [{ rotate: '-5deg' }, { scale: stampScale }] },
                  ]}
                >
                  <Text className="text-[11px] font-black tracking-wider text-[#FFF4B8]">
                    {`ACCESS DENIED · DEVICE ONLY (${decryptAttempts}x)`}
                  </Text>
                </Animated.View>
              ) : null}
              <Pressable
                onPress={handleDecrypt}
                testID="wrapped-decrypt-button"
                accessibilityRole="button"
                accessibilityLabel="Attempt Cloud Decryption"
                style={({ pressed }) => [
                  styles.accentActionPill,
                  {
                    backgroundColor: palette.accent,
                    transform: [{ scale: pressed ? 0.96 : 1 }],
                  },
                ]}
              >
                <SystemIcon name="lock.fill" mdName="Lock" size={13} color="#111115" />
                <Text className="text-xs font-extrabold text-[#111115]">
                  Attempt Cloud Decryption
                </Text>
              </Pressable>
            </Animated.View>
          </View>
        );

      case 'twin': {
        const twinLabel = WRAPPED_FAKE_TWINS[twinIndex % WRAPPED_FAKE_TWINS.length];
        return (
          <View className="gap-5">
            {answerBlock(true)}
            <TwinVennVisual
              twinLabel={twinLabel}
              twinIndex={twinIndex}
              cardBg={cardBg}
              cardBorder={cardBorder}
              onReroll={() => {
                safeHaptics('selection');
                setTwinIndex((prev) => (prev + 1) % WRAPPED_FAKE_TWINS.length);
              }}
            />
          </View>
        );
      }

      case 'plotTwist':
        return (
          <View className="items-center gap-4">
            <Text style={[styles.zeroHero, { color: palette.accent }]}>
              {rollingStat ?? '0 KB'}
            </Text>
            {answerBlock(true)}
            <View style={[styles.archPill, { backgroundColor: cardBg, borderColor: cardBorder }]}>
              <View style={styles.mintDot} />
              <Text className="text-xs font-bold text-white">Zero-retention architecture</Text>
            </View>
          </View>
        );

      case 'summary':
        return (
          <View className="gap-4">
            <View className="gap-1.5">
              <Text style={[styles.summaryTitle, { color: palette.text }]}>{slide.question}</Text>
              <Text style={[styles.subcopy, { color: palette.muted }]}>{slide.sub}</Text>
            </View>
            <View
              style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
            >
              <View className="flex-row flex-wrap gap-2">
                {WRAPPED_SUMMARY_STATS.map((stat) => (
                  <View key={stat.label} style={styles.statTile}>
                    <Text className="text-[11px] text-white/65">{stat.label}</Text>
                    <Text
                      style={{
                        color: stat.mint ? '#3BF5A4' : palette.accent,
                        fontSize: 13,
                        fontWeight: '900',
                        marginTop: 2,
                      }}
                    >
                      {stat.value}
                    </Text>
                  </View>
                ))}
              </View>

              <View className="mt-3 flex-row gap-2">
                <Pressable
                  onPress={() => {
                    handleShare().catch(() => undefined);
                  }}
                  testID="wrapped-share-button"
                  accessibilityRole="button"
                  accessibilityLabel="Share"
                  style={({ pressed }) => [
                    styles.sharePrimaryButton,
                    {
                      backgroundColor: palette.accent,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <SystemIcon
                    name="square.and.arrow.up"
                    mdName="Share2"
                    size={14}
                    color="#111115"
                  />
                  <Text className="text-xs font-extrabold text-[#111115]">Share</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    handleCopyCaption().catch(() => undefined);
                  }}
                  testID="wrapped-copy-button"
                  accessibilityRole="button"
                  accessibilityLabel="Copy"
                  style={({ pressed }) => [
                    styles.shareSecondaryButton,
                    { transform: [{ scale: pressed ? 0.97 : 1 }] },
                  ]}
                >
                  <SystemIcon name="doc.on.doc" mdName="Copy" size={14} color="#FFFFFF" />
                  <Text className="text-xs font-bold text-white">Copy</Text>
                </Pressable>
              </View>

              {shareStatus ? (
                <Text className="mt-2 text-center text-xs font-semibold text-[#3BF5A4]">
                  {shareStatus === 'copied' ? 'Copied to clipboard' : 'Shared!'}
                </Text>
              ) : null}
            </View>
          </View>
        );
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
    >
      <View style={[styles.container, { backgroundColor: palette.bg }]} testID="wrapped-modal">
        <StatusBar style={palette.darkText ? 'dark' : 'light'} />

        {/* Pure graphic Wrapped pattern background (no background text) */}
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <View
            style={[
              styles.bgOrbTop,
              { backgroundColor: palette.secondary, opacity: palette.darkText ? 0.14 : 0.34 },
            ]}
          />
          <View
            style={[
              styles.bgOrbBottom,
              { backgroundColor: palette.accent, opacity: palette.darkText ? 0.1 : 0.2 },
            ]}
          />
          <Animated.View style={[styles.contourWrap, { transform: [{ translateX: waveShift }] }]}>
            <Svg width="100%" height={200} viewBox="0 0 460 200">
              <Path
                d="M-20 40 C 75 -10, 165 110, 260 55 C 345 5, 410 85, 500 30"
                fill="none"
                stroke={palette.accent}
                strokeWidth={3}
                strokeLinecap="round"
                opacity={0.2}
              />
              <Path
                d="M-20 76 C 75 26, 165 146, 260 91 C 345 41, 410 121, 500 66"
                fill="none"
                stroke={palette.accent}
                strokeWidth={2.5}
                strokeLinecap="round"
                opacity={0.14}
              />
              <Path
                d="M-20 112 C 75 62, 165 182, 260 127 C 345 77, 410 157, 500 102"
                fill="none"
                stroke={palette.accent}
                strokeWidth={2}
                strokeLinecap="round"
                opacity={0.09}
              />
            </Svg>
          </Animated.View>
          <Animated.View style={[styles.bgStarburst, { transform: [{ rotate: starRotate }] }]}>
            <Svg width={72} height={72} viewBox="0 0 64 64">
              <Path
                d="M32 2L38 24L60 22L42 36L52 56L32 44L12 56L22 36L4 22L26 24L32 2Z"
                fill={palette.accent}
                opacity={0.22}
              />
            </Svg>
          </Animated.View>
          <View style={styles.bottomRibbon}>
            <Svg width="100%" height={110} viewBox="0 0 460 110">
              <Path
                d="M-20 76 C 80 8, 170 118, 260 52 C 340 -4, 400 88, 480 36"
                fill="none"
                stroke={palette.accent}
                strokeWidth={16}
                strokeLinecap="round"
                opacity={0.18}
              />
            </Svg>
          </View>
        </View>

        <SafeAreaView className="flex-1 justify-between px-6 pt-3 pb-5">
          {/* Top Progress Bar + Header + Question */}
          <View className="gap-4">
            <View className="flex-row gap-1.5">
              {MOBILE_WRAPPED_SLIDES.map((item, idx) => (
                <Pressable
                  key={item.id}
                  onPress={() => goToSlide(idx, idx <= slideIndex)}
                  accessibilityRole="button"
                  accessibilityLabel={`Go to slide ${idx + 1}`}
                  style={[
                    styles.progressTrack,
                    {
                      backgroundColor: palette.darkText
                        ? 'rgba(0,0,0,0.18)'
                        : 'rgba(255,255,255,0.28)',
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.progressFill,
                      {
                        width: idx <= slideIndex ? '100%' : '0%',
                        backgroundColor: palette.darkText ? '#111115' : '#FFFFFF',
                      },
                    ]}
                  />
                </Pressable>
              ))}
            </View>

            <View className="flex-row items-center justify-between">
              <View className="flex-row items-center gap-2">
                <WrappedBrandTile size={26} />
                <Text
                  style={{
                    color: palette.darkText ? '#111115' : '#FFFFFF',
                    fontSize: 13,
                    fontWeight: '700',
                  }}
                >
                  OpenWhispr Unwrapped
                </Text>
              </View>
              <Pressable
                onPress={onClose}
                testID="wrapped-modal-close"
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={[
                  styles.closeCircle,
                  {
                    backgroundColor: palette.darkText ? 'rgba(0,0,0,0.1)' : 'rgba(0,0,0,0.28)',
                  },
                ]}
              >
                <SystemIcon
                  name="xmark"
                  mdName="X"
                  size={15}
                  color={palette.darkText ? '#111115' : '#FFFFFF'}
                />
              </Pressable>
            </View>

            <View className="gap-2 pt-1">
              <View style={[styles.eyebrowPill, { backgroundColor: palette.pillBg }]}>
                <Text style={[styles.eyebrowText, { color: palette.pillText }]}>
                  {slide.eyebrow}
                </Text>
              </View>
              {!slide.isCover ? (
                <Text
                  testID={`wrapped-question-${slide.id}`}
                  style={[styles.questionTitle, { color: palette.text }]}
                >
                  {slide.question}
                </Text>
              ) : null}
            </View>
          </View>

          {/* Center Stage: Drumroll or Centered Animated Answer Hero */}
          {isWaitingReveal ? (
            <DrumrollStage
              accent={palette.accent}
              darkText={palette.darkText}
              onReveal={revealNow}
            />
          ) : (
            <View className="flex-1 justify-center py-3">
              {!slide.isCover ? (
                <ShockwaveSparks accent={palette.accent} triggerKey={burstKey} />
              ) : null}
              <Animated.View
                style={{
                  opacity: heroOpacity,
                  transform: [{ scale: heroScale }],
                }}
              >
                {renderAnswerHero()}
              </Animated.View>
            </View>
          )}

          {/* Clean Bottom Navigation (Zero Footers) */}
          <View className="flex-row items-center justify-between pt-2">
            {slideIndex > 0 ? (
              <Pressable
                onPress={goBack}
                testID="wrapped-back-button"
                accessibilityRole="button"
                accessibilityLabel="Back"
                style={[
                  styles.navBackPill,
                  {
                    backgroundColor: palette.darkText
                      ? 'rgba(0,0,0,0.09)'
                      : 'rgba(255,255,255,0.14)',
                  },
                ]}
              >
                <SystemIcon
                  name="arrow.left"
                  mdName="ArrowLeft"
                  size={14}
                  color={palette.darkText ? '#111115' : '#FFFFFF'}
                />
                <Text
                  style={{
                    color: palette.darkText ? '#111115' : '#FFFFFF',
                    fontSize: 13,
                    fontWeight: '700',
                  }}
                >
                  Back
                </Text>
              </Pressable>
            ) : (
              <View />
            )}

            {!isWaitingReveal ? (
              slideIndex < MOBILE_WRAPPED_SLIDES.length - 1 ? (
                <Pressable
                  onPress={advance}
                  testID="wrapped-next-button"
                  accessibilityRole="button"
                  accessibilityLabel={slideIndex === 0 ? 'Unwrap' : 'Next'}
                  style={({ pressed }) => [
                    styles.navNextPill,
                    {
                      backgroundColor: palette.accent,
                      transform: [{ scale: pressed ? 0.96 : 1 }],
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: palette.darkText ? '#FFFFFF' : '#111115',
                      fontSize: 13,
                      fontWeight: '800',
                    }}
                  >
                    {slideIndex === 0 ? 'Unwrap' : 'Next'}
                  </Text>
                  <SystemIcon
                    name="arrow.right"
                    mdName="ArrowRight"
                    size={14}
                    color={palette.darkText ? '#FFFFFF' : '#111115'}
                  />
                </Pressable>
              ) : (
                <Pressable
                  onPress={replay}
                  testID="wrapped-replay-button"
                  accessibilityRole="button"
                  accessibilityLabel="Replay"
                  style={styles.navReplayPill}
                >
                  <SystemIcon
                    name="arrow.counterclockwise"
                    mdName="RotateCcw"
                    size={13}
                    color="#FFFFFF"
                  />
                  <Text className="text-xs font-bold text-white">Replay</Text>
                </Pressable>
              )
            ) : null}
          </View>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  bgOrbTop: {
    position: 'absolute',
    top: -70,
    right: -60,
    width: 240,
    height: 240,
    borderRadius: 120,
  },
  bgOrbBottom: {
    position: 'absolute',
    bottom: -80,
    left: -60,
    width: 260,
    height: 260,
    borderRadius: 130,
  },
  contourWrap: {
    position: 'absolute',
    left: -20,
    right: -20,
    top: '18%',
  },
  bgStarburst: {
    position: 'absolute',
    top: 86,
    right: 12,
  },
  bottomRibbon: {
    position: 'absolute',
    left: -20,
    right: -20,
    bottom: -10,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
  closeCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyebrowPill: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 4,
  },
  eyebrowText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.9,
    textTransform: 'uppercase',
  },
  questionTitle: {
    fontSize: 24,
    lineHeight: 29,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  coverTitle: {
    fontSize: 38,
    lineHeight: 40,
    fontWeight: '900',
    letterSpacing: -0.9,
    textAlign: 'center',
  },
  coverDashedRing: {
    position: 'absolute',
    width: 122,
    height: 122,
    borderRadius: 61,
    borderWidth: 2,
    borderStyle: 'dashed',
    opacity: 0.45,
  },
  textGroup: { gap: 8 },
  centeredTextGroup: { gap: 8, alignItems: 'center' },
  textCenter: { textAlign: 'center' },
  answerHeadline: {
    fontSize: 34,
    lineHeight: 36,
    fontWeight: '900',
    letterSpacing: -0.7,
  },
  subcopy: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '500',
  },
  surfaceCard: {
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1.5,
    padding: 16,
  },
  bigMonoValue: {
    fontSize: 28,
    fontWeight: '900',
    textAlign: 'center',
    letterSpacing: -0.5,
  },
  glassActionPill: {
    marginTop: 14,
    alignSelf: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.28)',
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  accentActionPill: {
    marginTop: 6,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  darkActionPill: {
    marginTop: 12,
    alignSelf: 'center',
    borderRadius: 999,
    backgroundColor: '#111115',
    paddingHorizontal: 16,
    paddingVertical: 8,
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
  auraHalo: {
    position: 'absolute',
    width: 136,
    height: 136,
    borderRadius: 68,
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
    width: 98,
    height: 98,
    borderRadius: 49,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
    backgroundColor: 'rgba(15, 18, 28, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostEyesRow: {
    position: 'absolute',
    top: 34,
    flexDirection: 'row',
    gap: 8,
  },
  ghostEye: {
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#FFFFFF',
  },
  redactedChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    backgroundColor: 'rgba(0, 0, 0, 0.78)',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  deniedStamp: {
    alignSelf: 'center',
    marginBottom: 8,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: '#FFF4B8',
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  twinCircle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    borderWidth: 2,
    borderColor: 'rgba(17, 17, 21, 0.24)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  matchBadge: {
    position: 'absolute',
    bottom: -2,
    borderRadius: 999,
    backgroundColor: '#111115',
    paddingHorizontal: 12,
    paddingVertical: 3,
  },
  zeroHero: {
    fontSize: 76,
    lineHeight: 80,
    fontWeight: '900',
    letterSpacing: -2.5,
  },
  archPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  mintDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#3BF5A4',
  },
  summaryTitle: {
    fontSize: 30,
    lineHeight: 33,
    fontWeight: '900',
    letterSpacing: -0.6,
  },
  statTile: {
    width: '48%',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    padding: 10,
  },
  sharePrimaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    paddingVertical: 10,
  },
  shareSecondaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.22)',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    paddingVertical: 10,
  },
  navBackPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 36,
    borderRadius: 999,
    paddingHorizontal: 14,
  },
  navNextPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    borderRadius: 999,
    paddingHorizontal: 18,
  },
  navReplayPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.22)',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    paddingHorizontal: 16,
  },
});
