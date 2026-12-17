import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Clipboard from 'expo-clipboard';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { readableColumn } from '@/components/ui/readableColumn';
import { requiresRealAccount } from '@/lib/accountAccess';
import { fetchReferralStats } from '@/lib/referralApi';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { WrappedBrandTile } from './WrappedBanner';
import {
  AuraGhostVisual,
  DrumrollStage,
  PeakHourChart,
  ShockwaveSparks,
  TwinVennVisual,
} from './WrappedVisuals';
import {
  formatWrappedShareMessage,
  MOBILE_WRAPPED_SLIDES,
  useWrappedReducedMotion,
  WRAPPED_FAKE_TWINS,
  WRAPPED_FAKE_WORDS,
  WRAPPED_SUMMARY_STATS,
  type MobileWrappedSlide,
} from './wrappedSlides';

interface WrappedModalProps {
  visible: boolean;
  onClose: () => void;
}

const REDACTED_BLOCKS = ['████████', '██████', '██████████', '█████'] as const;
const CIPHER_FLASH = ['0x4F 0x57', '0x00 0xFF', '0xDE 0xAD', '0x00 0x00'] as const;
const PLOT_TWIST_ODOMETER = ['9.4 GB', '2.1 GB', '418 MB', '64 MB', '890 KB', '14 KB'] as const;
const PROGRESS_HIT_SLOP = { top: 18, bottom: 18, left: 4, right: 4 };
const CLOSE_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 };
const PILL_HIT_SLOP = { top: 6, bottom: 6, left: 10, right: 10 };
const SWIPE_THRESHOLD = 32;
const SWIPE_VELOCITY = 0.35;
const REFERRAL_WAIT_MS = 800;
const noop = () => undefined;

export function WrappedModal({ visible, onClose }: WrappedModalProps) {
  const reducedMotion = useWrappedReducedMotion();
  const user = useAuthStore((state) => state.user);
  const sessionCookie = useAuthStore((state) => state.sessionCookie);
  const [slideIndex, setSlideIndex] = useState(0);
  const [revealed, setRevealed] = useState(true);
  const [burstKey, setBurstKey] = useState(0);
  const [guessIndex, setGuessIndex] = useState(-1);
  const [rouletteWord, setRouletteWord] = useState<string | null>(null);
  const [decryptAttempts, setDecryptAttempts] = useState(0);
  const [decrypting, setDecrypting] = useState(false);
  const [twinIndex, setTwinIndex] = useState(0);
  const [rollingStat, setRollingStat] = useState<string | null>(null);
  const [shareStatus, setShareStatus] = useState<'copied' | 'shared' | 'failed' | null>(null);
  const [stageOverflows, setStageOverflows] = useState(false);

  const heroScale = useRef(new Animated.Value(1)).current;
  const heroOpacity = useRef(new Animated.Value(1)).current;
  const bgSpin = useRef(new Animated.Value(0)).current;
  const bgWave = useRef(new Animated.Value(0)).current;
  const vaultShake = useRef(new Animated.Value(0)).current;
  const stampScale = useRef(new Animated.Value(1)).current;
  const decryptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSharingRef = useRef(false);
  const referralLinkRef = useRef<string | null>(null);
  const referralUserIdRef = useRef<string | null>(null);
  const referralFetchRef = useRef<Promise<string | null> | null>(null);
  const stageViewportHeightRef = useRef(0);
  const stageContentHeightRef = useRef(0);
  const stageOverflowsRef = useRef(false);

  const slide: MobileWrappedSlide = MOBILE_WRAPPED_SLIDES[slideIndex];
  const palette = slide.palette;
  const isWaitingReveal = !slide.isCover && !revealed;

  const clearDecryptTimer = useCallback(() => {
    if (decryptTimerRef.current !== null) {
      clearTimeout(decryptTimerRef.current);
      decryptTimerRef.current = null;
    }
  }, []);

  const resetSlideGags = useCallback(() => {
    clearDecryptTimer();
    setGuessIndex(-1);
    setRouletteWord(null);
    setDecryptAttempts(0);
    setDecrypting(false);
    setTwinIndex(0);
    setRollingStat(null);
    setShareStatus(null);
  }, [clearDecryptTimer]);

  const triggerHeroSpring = useCallback(() => {
    if (reducedMotion) {
      heroScale.setValue(1);
      heroOpacity.setValue(1);
      return;
    }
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
  }, [heroOpacity, heroScale, reducedMotion]);

  const revealNow = useCallback(() => {
    safeHaptics('medium');
    if (!reducedMotion) {
      if (slide.id === 'topWord') {
        setRouletteWord(WRAPPED_FAKE_WORDS[0]);
      } else if (slide.id === 'plotTwist') {
        setRollingStat(PLOT_TWIST_ODOMETER[0]);
      }
    }
    setRevealed(true);
    setBurstKey((prev) => prev + 1);
    triggerHeroSpring();
  }, [reducedMotion, slide.id, triggerHeroSpring]);

  const triggerHeroSpringRef = useRef(triggerHeroSpring);
  triggerHeroSpringRef.current = triggerHeroSpring;

  const resetStageOverflow = useCallback(() => {
    stageViewportHeightRef.current = 0;
    stageContentHeightRef.current = 0;
    stageOverflowsRef.current = false;
    setStageOverflows(false);
  }, []);

  const updateStageOverflow = useCallback(() => {
    const overflows =
      stageViewportHeightRef.current > 0 &&
      stageContentHeightRef.current > stageViewportHeightRef.current + 8;
    if (overflows !== stageOverflowsRef.current) {
      stageOverflowsRef.current = overflows;
      setStageOverflows(overflows);
    }
  }, []);

  const goToSlide = useCallback(
    (nextIndex: number, startRevealed: boolean) => {
      const clamped = Math.max(0, Math.min(MOBILE_WRAPPED_SLIDES.length - 1, nextIndex));
      resetSlideGags();
      resetStageOverflow();
      setBurstKey(0);
      setSlideIndex(clamped);
      const shouldReveal = startRevealed || Boolean(MOBILE_WRAPPED_SLIDES[clamped].isCover);
      setRevealed(shouldReveal);
      if (shouldReveal) triggerHeroSpring();
    },
    [resetSlideGags, resetStageOverflow, triggerHeroSpring],
  );

  const advance = useCallback(() => {
    if (!slide.isCover && !revealed) {
      revealNow();
      return;
    }
    if (slideIndex < MOBILE_WRAPPED_SLIDES.length - 1) {
      safeHaptics(slideIndex === 0 ? 'medium' : 'selection');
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
    safeHaptics('medium');
    goToSlide(0, true);
  }, [goToSlide]);

  const handleClose = useCallback(() => {
    safeHaptics('light');
    onClose();
  }, [onClose]);

  const swipeActionsRef = useRef({ advance, goBack });
  swipeActionsRef.current = { advance, goBack };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gesture) => {
          const absX = Math.abs(gesture.dx);
          const absY = Math.abs(gesture.dy);
          if (absX > 20 && absX > absY * 1.2) return true;
          if (!stageOverflowsRef.current && absY > 20 && absY > absX * 1.2) return true;
          return false;
        },
        onPanResponderRelease: (_evt, gesture) => {
          const absX = Math.abs(gesture.dx);
          const absY = Math.abs(gesture.dy);
          if (absY >= absX && !stageOverflowsRef.current) {
            if (
              gesture.dy < -SWIPE_THRESHOLD ||
              (gesture.dy < -12 && gesture.vy < -SWIPE_VELOCITY)
            ) {
              swipeActionsRef.current.advance();
            } else if (
              gesture.dy > SWIPE_THRESHOLD ||
              (gesture.dy > 12 && gesture.vy > SWIPE_VELOCITY)
            ) {
              swipeActionsRef.current.goBack();
            }
          } else if (
            gesture.dx < -SWIPE_THRESHOLD ||
            (gesture.dx < -12 && gesture.vx < -SWIPE_VELOCITY)
          ) {
            swipeActionsRef.current.advance();
          } else if (
            gesture.dx > SWIPE_THRESHOLD ||
            (gesture.dx > 12 && gesture.vx > SWIPE_VELOCITY)
          ) {
            swipeActionsRef.current.goBack();
          }
        },
      }),
    [],
  );

  useEffect(() => {
    if (!visible) {
      clearDecryptTimer();
      resetStageOverflow();
      bgSpin.setValue(0);
      bgWave.setValue(0);
      return;
    }
    setSlideIndex(0);
    setRevealed(true);
    setBurstKey(0);
    resetStageOverflow();
    resetSlideGags();
    triggerHeroSpringRef.current();
  }, [bgSpin, bgWave, clearDecryptTimer, resetSlideGags, resetStageOverflow, visible]);

  useEffect(() => {
    if (!visible || reducedMotion) {
      bgSpin.setValue(0);
      bgWave.setValue(0);
      return;
    }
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
  }, [bgSpin, bgWave, reducedMotion, visible]);

  useEffect(() => clearDecryptTimer, [clearDecryptTimer]);

  // Prefetch the user's referral link while browsing slides so Share / Copy is instant
  useEffect(() => {
    const userId = user?.id ?? null;
    if (referralUserIdRef.current !== userId) {
      referralUserIdRef.current = userId;
      referralLinkRef.current = null;
      referralFetchRef.current = null;
    }
    if (!visible || requiresRealAccount(user) || referralLinkRef.current) {
      return;
    }

    let cancelled = false;
    const pending = fetchReferralStats(sessionCookie)
      .then((stats) => {
        const link = stats?.referralLink?.trim() || null;
        if (!cancelled) {
          referralLinkRef.current = link;
        }
        return link;
      })
      .catch(() => null)
      .finally(() => {
        if (referralFetchRef.current === pending) {
          referralFetchRef.current = null;
        }
      });

    referralFetchRef.current = pending;
    return () => {
      cancelled = true;
    };
  }, [sessionCookie, user, visible]);

  const resolveReferralLink = useCallback(async (): Promise<string | null> => {
    if (referralLinkRef.current) return referralLinkRef.current;
    const pending = referralFetchRef.current;
    if (!pending) return null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        pending,
        new Promise<null>((resolve) => {
          timeoutId = setTimeout(() => resolve(null), REFERRAL_WAIT_MS);
        }),
      ]);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }, []);

  // Slide 2 (Top Word): Slot-machine word roulette on reveal with tactile ticks + landing thud
  useEffect(() => {
    if (!visible || slide.id !== 'topWord' || !revealed || guessIndex >= 0) return;
    if (reducedMotion) {
      setRouletteWord(null);
      return;
    }
    const steps = [0, 2, 1, 3, 4];
    const delays = [0, 160, 340, 550, 800];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    steps.forEach((wordIdx, i) => {
      if (i === 0) return;
      timers.push(
        setTimeout(() => {
          safeHaptics('selection');
          setRouletteWord(WRAPPED_FAKE_WORDS[wordIdx]);
        }, delays[i]),
      );
    });
    timers.push(
      setTimeout(() => {
        setRouletteWord(null);
        safeHaptics('heavy');
      }, 1100),
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [guessIndex, reducedMotion, revealed, slide.id, visible]);

  // Slide 7 (Plot Twist): High-speed odometer crash to 0 KB with wheel ticks + payoff
  useEffect(() => {
    if (!visible || slide.id !== 'plotTwist' || !revealed) return;
    if (reducedMotion) {
      setRollingStat(null);
      return;
    }
    const delays = [0, 65, 140, 225, 325, 440];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    PLOT_TWIST_ODOMETER.forEach((step, idx) => {
      if (idx === 0) return;
      timers.push(
        setTimeout(() => {
          safeHaptics('selection');
          setRollingStat(step);
        }, delays[idx]),
      );
    });
    timers.push(
      setTimeout(() => {
        setRollingStat(null);
        safeHaptics('success');
        setBurstKey((prev) => prev + 1);
      }, 575),
    );
    return () => timers.forEach((id) => clearTimeout(id));
  }, [reducedMotion, revealed, slide.id, visible]);

  const handleDecrypt = useCallback(() => {
    safeHaptics('error');
    setDecrypting(true);
    setDecryptAttempts((prev) => prev + 1);
    if (!reducedMotion) {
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
        Animated.spring(stampScale, {
          toValue: 1,
          friction: 5,
          tension: 120,
          useNativeDriver: true,
        }),
      ]).start();
    }
    clearDecryptTimer();
    decryptTimerRef.current = setTimeout(() => {
      decryptTimerRef.current = null;
      setDecrypting(false);
    }, 260);
  }, [clearDecryptTimer, reducedMotion, stampScale, vaultShake]);

  const handleShare = useCallback(async () => {
    if (isSharingRef.current) return;
    isSharingRef.current = true;
    safeHaptics('selection');
    try {
      const message = formatWrappedShareMessage(await resolveReferralLink());
      const result = await Share.share({ message });
      // On Android, Share.share always resolves with sharedAction even when canceled.
      if (Platform.OS === 'ios' && result.action === Share.sharedAction) {
        safeHaptics('success');
        setShareStatus('shared');
      }
    } catch {
      safeHaptics('error');
      setShareStatus('failed');
    } finally {
      isSharingRef.current = false;
    }
  }, [resolveReferralLink]);

  const handleCopyCaption = useCallback(async () => {
    try {
      const message = formatWrappedShareMessage(await resolveReferralLink());
      await Clipboard.setStringAsync(message);
      safeHaptics('success');
      setShareStatus('copied');
    } catch {
      safeHaptics('error');
      setShareStatus('failed');
    }
  }, [resolveReferralLink]);

  const cardBg = palette.darkText ? 'rgba(17, 17, 21, 0.09)' : 'rgba(0, 0, 0, 0.28)';
  const cardBorder = palette.darkText ? 'rgba(17, 17, 21, 0.18)' : 'rgba(255, 255, 255, 0.18)';
  const starRotate = useMemo(
    () => bgSpin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }),
    [bgSpin],
  );
  const waveShift = useMemo(
    () => bgWave.interpolate({ inputRange: [0, 1], outputRange: [0, -14] }),
    [bgWave],
  );

  const renderAnswerHero = () => {
    const headlineColor = palette.darkText ? '#111115' : palette.accent;
    const answerBlock = (centered = false) => (
      <View style={centered ? styles.centeredTextGroup : styles.textGroup}>
        {slide.answerHeadline ? (
          <Text
            testID={`wrapped-answer-${slide.id}`}
            style={[styles.answerHeadline, centered && styles.textCenter, { color: headlineColor }]}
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
              <Text accessibilityRole="header" style={[styles.coverTitle, { color: palette.text }]}>
                {slide.question}
              </Text>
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
            <Pressable
              accessible={false}
              focusable={false}
              onPress={noop}
              style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
            >
              <Text className="mb-1 text-center text-[11px] font-bold tracking-widest text-white/75 uppercase">
                {showingGuess ? 'Wild guess (still wrong)' : 'Server result'}
              </Text>
              <Text
                testID="wrapped-top-word-value"
                style={[styles.bigMonoValue, { color: palette.accent }]}
              >
                {displayWord}
              </Text>
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => {
                  safeHaptics('light');
                  setRouletteWord(null);
                  setGuessIndex((prev) => (prev + 1) % WRAPPED_FAKE_WORDS.length);
                }}
                hitSlop={PILL_HIT_SLOP}
                testID="wrapped-guess-button"
                accessibilityRole="button"
                accessibilityLabel={showingGuess ? 'Guess again' : 'Take a wild guess'}
                style={styles.glassActionPill}
              >
                <Text style={styles.lightPillText}>
                  {showingGuess ? 'Guess again' : 'Take a wild guess'}
                </Text>
              </TouchableOpacity>
            </Pressable>
          </View>
        );
      }

      case 'peakHour':
        return (
          <View className="gap-5">
            {answerBlock(false)}
            <PeakHourChart
              accent={palette.accent}
              cardBg={cardBg}
              cardBorder={cardBorder}
              reducedMotion={reducedMotion}
            />
          </View>
        );

      case 'aura':
        return (
          <View className="items-center gap-5">
            <AuraGhostVisual accent={palette.accent} reducedMotion={reducedMotion} />
            {answerBlock(true)}
          </View>
        );

      case 'meetingTopic':
        return (
          <View className="gap-5">
            {answerBlock(false)}
            <Animated.View style={{ transform: [{ translateX: vaultShake }] }}>
              <Pressable
                accessible={false}
                focusable={false}
                onPress={noop}
                style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
              >
                <View className="mb-3 flex-row flex-wrap justify-center gap-1.5">
                  {REDACTED_BLOCKS.map((block, index) => (
                    <View
                      key={index}
                      style={[styles.redactedChip, decrypting && styles.redactedChipActive]}
                    >
                      <Text style={decrypting ? styles.cipherTextActive : styles.cipherTextIdle}>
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
                      {`ACCESS DENIED · YOUR EYES ONLY (${decryptAttempts}x)`}
                    </Text>
                  </Animated.View>
                ) : null}
                <TouchableOpacity
                  activeOpacity={0.82}
                  onPress={handleDecrypt}
                  hitSlop={PILL_HIT_SLOP}
                  testID="wrapped-decrypt-button"
                  accessibilityRole="button"
                  accessibilityLabel="Attempt Cloud Decryption"
                  style={[styles.accentActionPill, { backgroundColor: palette.accent }]}
                >
                  <SystemIcon name="lock.fill" mdName="Lock" size={14} color="#111115" />
                  <Text style={styles.darkPillText}>Attempt Cloud Decryption</Text>
                </TouchableOpacity>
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
              reducedMotion={reducedMotion}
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
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={[styles.zeroHero, { color: palette.accent }]}
            >
              {rollingStat ?? '0 KB'}
            </Text>
            {answerBlock(true)}
          </View>
        );

      case 'summary':
        return (
          <View className="gap-4">
            <View className="gap-1.5">
              <Text
                accessibilityRole="header"
                style={[styles.summaryTitle, { color: palette.text }]}
              >
                {slide.question}
              </Text>
              <Text style={[styles.subcopy, { color: palette.muted }]}>{slide.sub}</Text>
            </View>
            <View
              style={[styles.surfaceCard, { backgroundColor: cardBg, borderColor: cardBorder }]}
            >
              <View className="gap-2">
                {[0, 2].map((rowStart) => (
                  <View key={rowStart} className="flex-row gap-2">
                    {WRAPPED_SUMMARY_STATS.slice(rowStart, rowStart + 2).map((stat) => (
                      <View key={stat.label} style={styles.statTile}>
                        <Text className="text-[11px] text-white/65">{stat.label}</Text>
                        <Text
                          style={[
                            styles.statValue,
                            stat.mint ? styles.statValueMint : { color: palette.accent },
                          ]}
                        >
                          {stat.value}
                        </Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>

              <View className="mt-3 flex-row gap-2">
                <TouchableOpacity
                  activeOpacity={0.85}
                  onPress={() => {
                    handleShare().catch(() => undefined);
                  }}
                  testID="wrapped-share-button"
                  accessibilityRole="button"
                  accessibilityLabel="Share"
                  style={[styles.sharePrimaryButton, { backgroundColor: palette.accent }]}
                >
                  <SystemIcon
                    name="square.and.arrow.up"
                    mdName="Share2"
                    size={14}
                    color="#111115"
                  />
                  <Text style={styles.darkPillText}>Share</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  activeOpacity={0.8}
                  onPress={() => {
                    handleCopyCaption().catch(() => undefined);
                  }}
                  testID="wrapped-copy-button"
                  accessibilityRole="button"
                  accessibilityLabel="Copy"
                  style={styles.shareSecondaryButton}
                >
                  <SystemIcon name="doc.on.doc" mdName="Copy" size={14} color="#FFFFFF" />
                  <Text style={styles.lightPillText}>Copy</Text>
                </TouchableOpacity>
              </View>

              {shareStatus ? (
                <Text
                  testID="wrapped-share-status"
                  style={[
                    styles.shareStatusText,
                    shareStatus === 'failed' ? styles.shareStatusError : styles.shareStatusSuccess,
                  ]}
                >
                  {shareStatus === 'copied'
                    ? 'Copied to clipboard'
                    : shareStatus === 'shared'
                      ? 'Shared!'
                      : 'Could not share'}
                </Text>
              ) : null}
            </View>
          </View>
        );
    }
  };

  const showRevealBurst = !slide.isCover && revealed && burstKey > 0;
  const headerInk = palette.darkText ? styles.textDark : styles.textLight;

  const modalContent = (
    <View
      style={[styles.container, { backgroundColor: palette.bg }]}
      testID="wrapped-modal"
      {...panResponder.panHandlers}
    >
      {visible ? <StatusBar style={palette.darkText ? 'dark' : 'light'} animated /> : null}

      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <View
          style={[
            styles.bgOrbTop,
            palette.darkText ? styles.bgOrbTopLight : styles.bgOrbTopDark,
            { backgroundColor: palette.secondary },
          ]}
        />
        <View
          style={[
            styles.bgOrbBottom,
            palette.darkText ? styles.bgOrbBottomLight : styles.bgOrbBottomDark,
            { backgroundColor: palette.accent },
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

      <SafeAreaView style={styles.container}>
        <View style={[styles.safeContent, readableColumn]}>
          {/* Top Progress Bar + Header + Question */}
          <View className="gap-4">
            <View className="flex-row gap-1.5">
              {MOBILE_WRAPPED_SLIDES.map((item, idx) => (
                <Pressable
                  key={item.id}
                  onPress={() => {
                    if (idx === slideIndex) return;
                    safeHaptics('selection');
                    goToSlide(idx, idx < slideIndex);
                  }}
                  hitSlop={PROGRESS_HIT_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={`Go to slide ${idx + 1}`}
                  accessibilityState={{ selected: idx === slideIndex }}
                  style={[
                    styles.progressTrack,
                    palette.darkText ? styles.progressTrackLight : styles.progressTrackDark,
                  ]}
                >
                  <View
                    style={[
                      styles.progressFill,
                      idx <= slideIndex ? styles.progressFilled : styles.progressEmpty,
                      palette.darkText ? styles.progressFillDark : styles.progressFillLight,
                    ]}
                  />
                </Pressable>
              ))}
            </View>

            <View className="flex-row items-center justify-between">
              <View className="flex-row items-center gap-2">
                <WrappedBrandTile size={26} />
                <Text style={[styles.headerBrandText, headerInk]}>OpenWhispr Wrapped</Text>
              </View>
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={handleClose}
                testID="wrapped-modal-close"
                hitSlop={CLOSE_HIT_SLOP}
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={[
                  styles.closeCircle,
                  palette.darkText ? styles.closeCircleLight : styles.closeCircleDark,
                ]}
              >
                <SystemIcon
                  name="xmark"
                  mdName="X"
                  size={15}
                  color={palette.darkText ? '#111115' : '#FFFFFF'}
                />
              </TouchableOpacity>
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
                  accessibilityRole="header"
                  style={[styles.questionTitle, { color: palette.text }]}
                >
                  {slide.question}
                </Text>
              ) : null}
            </View>
          </View>

          {/* Center Stage: Drumroll or Scrollable Animated Answer Hero */}
          {isWaitingReveal ? (
            <DrumrollStage
              accent={palette.accent}
              darkText={palette.darkText}
              reducedMotion={reducedMotion}
              onReveal={revealNow}
            />
          ) : (
            <View
              key={slide.id}
              className="flex-1"
              onLayout={(event) => {
                stageViewportHeightRef.current = event.nativeEvent.layout.height;
                updateStageOverflow();
              }}
            >
              {showRevealBurst ? (
                <ShockwaveSparks
                  accent={palette.accent}
                  triggerKey={burstKey}
                  reducedMotion={reducedMotion}
                />
              ) : null}
              <ScrollView
                testID="wrapped-stage-scroll"
                className="flex-1"
                contentContainerStyle={styles.stageScrollContent}
                showsVerticalScrollIndicator={false}
                scrollEnabled={stageOverflows}
                bounces={false}
                onContentSizeChange={(_w, h) => {
                  stageContentHeightRef.current = h;
                  updateStageOverflow();
                }}
              >
                <Pressable
                  accessible={false}
                  focusable={false}
                  onPress={advance}
                  disabled={slideIndex >= MOBILE_WRAPPED_SLIDES.length - 1}
                  testID="wrapped-stage-tap"
                  style={styles.stageTapArea}
                >
                  <Animated.View
                    style={{
                      opacity: heroOpacity,
                      transform: [{ scale: heroScale }],
                    }}
                  >
                    {renderAnswerHero()}
                  </Animated.View>
                </Pressable>
              </ScrollView>
            </View>
          )}

          {/* Bottom Navigation */}
          <View className="flex-row items-center justify-between pt-2">
            {slideIndex > 0 ? (
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={goBack}
                testID="wrapped-back-button"
                accessibilityRole="button"
                accessibilityLabel="Back"
                style={[
                  styles.navBackPill,
                  palette.darkText ? styles.navBackLight : styles.navBackDark,
                ]}
              >
                <SystemIcon
                  name="arrow.left"
                  mdName="ArrowLeft"
                  size={14}
                  color={palette.darkText ? '#111115' : '#FFFFFF'}
                />
                <Text style={[styles.navBackText, headerInk]}>Back</Text>
              </TouchableOpacity>
            ) : (
              <View />
            )}

            {!isWaitingReveal ? (
              slideIndex < MOBILE_WRAPPED_SLIDES.length - 1 ? (
                <TouchableOpacity
                  activeOpacity={0.85}
                  onPress={advance}
                  testID="wrapped-next-button"
                  accessibilityRole="button"
                  accessibilityLabel={slideIndex === 0 ? 'Unwrap' : 'Next'}
                  style={[styles.navNextPill, { backgroundColor: palette.accent }]}
                >
                  <Text
                    style={[
                      styles.navNextText,
                      palette.darkText ? styles.textLight : styles.textDark,
                    ]}
                  >
                    {slideIndex === 0 ? 'Unwrap' : 'Next'}
                  </Text>
                  <SystemIcon
                    name="arrow.right"
                    mdName="ArrowRight"
                    size={14}
                    color={palette.darkText ? '#FFFFFF' : '#111115'}
                  />
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  activeOpacity={0.8}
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
                  <Text style={styles.lightPillText}>Replay</Text>
                </TouchableOpacity>
              )
            ) : null}
          </View>
        </View>
      </SafeAreaView>
    </View>
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      backdropColor={palette.bg}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleClose}
    >
      {typeof SafeAreaProvider === 'function' ? (
        <SafeAreaProvider>{modalContent}</SafeAreaProvider>
      ) : (
        modalContent
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeContent: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: 24,
    paddingTop: 12,
    paddingBottom: 20,
  },
  stageScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingVertical: 12,
  },
  stageTapArea: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  bgOrbTop: {
    position: 'absolute',
    top: -70,
    right: -60,
    width: 240,
    height: 240,
    borderRadius: 120,
  },
  bgOrbTopLight: {
    opacity: 0.14,
  },
  bgOrbTopDark: {
    opacity: 0.34,
  },
  bgOrbBottom: {
    position: 'absolute',
    bottom: -80,
    left: -60,
    width: 260,
    height: 260,
    borderRadius: 130,
  },
  bgOrbBottomLight: {
    opacity: 0.1,
  },
  bgOrbBottomDark: {
    opacity: 0.2,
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
  progressTrackLight: {
    backgroundColor: 'rgba(0, 0, 0, 0.18)',
  },
  progressTrackDark: {
    backgroundColor: 'rgba(255, 255, 255, 0.28)',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
  },
  progressFilled: {
    width: '100%',
  },
  progressEmpty: {
    width: '0%',
  },
  progressFillDark: {
    backgroundColor: '#111115',
  },
  progressFillLight: {
    backgroundColor: '#FFFFFF',
  },
  headerBrandText: {
    fontSize: 13,
    fontWeight: '700',
  },
  textDark: {
    color: '#111115',
  },
  textLight: {
    color: '#FFFFFF',
  },
  closeCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeCircleLight: {
    backgroundColor: 'rgba(0, 0, 0, 0.1)',
  },
  closeCircleDark: {
    backgroundColor: 'rgba(0, 0, 0, 0.28)',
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
    borderColor: 'rgba(255, 255, 255, 0.32)',
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    paddingHorizontal: 18,
    paddingVertical: 9,
  },
  accentActionPill: {
    marginTop: 8,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 11,
  },
  lightPillText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  darkPillText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#111115',
  },
  redactedChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    backgroundColor: 'rgba(0, 0, 0, 0.78)',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  redactedChipActive: {
    borderColor: 'rgba(255, 244, 184, 0.7)',
  },
  cipherTextActive: {
    color: '#FFF4B8',
    fontSize: 12,
    fontWeight: '700',
  },
  cipherTextIdle: {
    color: 'rgba(255, 255, 255, 0.35)',
    fontSize: 12,
    fontWeight: '700',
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
  zeroHero: {
    fontSize: 76,
    lineHeight: 80,
    fontWeight: '900',
    letterSpacing: -2.5,
  },
  summaryTitle: {
    fontSize: 30,
    lineHeight: 33,
    fontWeight: '900',
    letterSpacing: -0.6,
  },
  statTile: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    padding: 10,
  },
  statValue: {
    fontSize: 13,
    fontWeight: '900',
    marginTop: 2,
  },
  statValueMint: {
    color: '#3BF5A4',
  },
  sharePrimaryButton: {
    flex: 1,
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  shareSecondaryButton: {
    flex: 1,
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.24)',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  shareStatusText: {
    marginTop: 8,
    textAlign: 'center',
    fontSize: 12,
    fontWeight: '600',
  },
  shareStatusSuccess: {
    color: '#3BF5A4',
  },
  shareStatusError: {
    color: '#FF9EB2',
  },
  navBackPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    height: 40,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 16,
  },
  navBackLight: {
    backgroundColor: 'rgba(17, 17, 21, 0.14)',
    borderColor: 'rgba(17, 17, 21, 0.18)',
  },
  navBackDark: {
    backgroundColor: 'rgba(0, 0, 0, 0.28)',
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
  navBackText: {
    fontSize: 13,
    fontWeight: '700',
  },
  navNextPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 40,
    borderRadius: 999,
    paddingHorizontal: 20,
  },
  navNextText: {
    fontSize: 13,
    fontWeight: '800',
  },
  navReplayPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 40,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.24)',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    paddingHorizontal: 18,
  },
});
