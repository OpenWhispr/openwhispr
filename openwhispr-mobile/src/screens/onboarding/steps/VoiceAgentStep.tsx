import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type TextInputInstance,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useOnboardingPracticeMode } from '@/hooks/useOnboardingPracticeMode';
import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { BRAND, iosColor } from '@/config/colors';
import { AppFont } from '@/lib/fonts';
import { isDictationAgentEnabled } from '@/lib/dictationAgent';
import { enableOnboardingAgentTry, hideKeyboardAgentHints } from '@/lib/keyboardAgentSync';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { addKeyboardStatusChangedListener } from '../../../../modules/app-group-storage/src';

type InteractivePhase = 'idle' | 'listening' | 'draft' | 'casual' | 'inserted';
type LivePhase = 'start' | 'asking' | 'ready' | 'done';

const LIVE_PROMPT = 'Tell Sam I’m running 10 minutes late.';
const DRAFT_DEFAULT = 'Hey Sam, I’m running about 10 minutes late — see you soon!';
const DRAFT_CASUAL = 'Hey Sam! Running ~10 mins behind, be right there!';
const SIM_DRAFT_DELAY_MS = 900;

const FINAL_ERROR_NOTES: Record<string, string> = {
  account_required: 'The live try isn’t available right now. Sign in shortly to use it in any app.',
  usage_limit: 'You’ve reached the weekly word limit. Try the voice assistant once it resets.',
};

export function VoiceAgentStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('voice-agent');
  const [mode, setMode] = useState<'interactive' | 'live'>('interactive');
  // Only override active processing mode to Cloud when the user opts into the live try.
  const { localSelected } = useOnboardingPracticeMode(mode === 'live');
  const user = useAuthStore((state) => state.user);
  const config = useConfigStore((state) => state.config);
  const keyboardSkipped = useOnboardingStore((state) => state.keyboardSkipped);
  const agentEnabled = isDictationAgentEnabled(config ?? { defaultMode: 'cloud' });
  const canTryLive = !keyboardSkipped && !localSelected && !!user && agentEnabled;

  if (mode === 'live' && canTryLive) {
    return (
      <LiveVoiceAgentView
        progress={progress}
        onBack={() => {
          Keyboard.dismiss();
          setMode('interactive');
        }}
        onContinue={goNext}
        onSwitchToPreview={() => {
          Keyboard.dismiss();
          setMode('interactive');
        }}
      />
    );
  }

  return (
    <InteractiveVoiceAgentView
      progress={progress}
      onBack={goBack}
      onContinue={goNext}
      onTryLive={canTryLive ? () => setMode('live') : undefined}
    />
  );
}

/**
 * Interactive 2-tap keyboard replica: teaches the Mic vs. Wand distinction, exact wand
 * location (top-right toolbar), Draft Card, and tone tweaking without back-to-back voice fatigue
 * or failure modes in quiet/offline/local environments.
 */
function InteractiveVoiceAgentView({
  progress,
  onBack,
  onContinue,
  onTryLive,
}: {
  progress: ReturnType<typeof useOnboardingStep>['progress'];
  onBack: () => Promise<void>;
  onContinue: () => Promise<void>;
  onTryLive?: () => void;
}): ReactElement {
  const [phase, setPhase] = useState<InteractivePhase>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleWandTap = (): void => {
    if (phase === 'listening') return;
    safeHaptics('light');
    setPhase('listening');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      safeHaptics('light');
      setPhase('draft');
    }, SIM_DRAFT_DELAY_MS);
  };

  const handleToggleCasual = (): void => {
    safeHaptics('selection');
    setPhase((current) => (current === 'casual' ? 'draft' : 'casual'));
  };

  const handleInsert = (): void => {
    safeHaptics('success');
    setPhase('inserted');
  };

  const isListening = phase === 'listening';
  const isDraft = phase === 'draft' || phase === 'casual';
  const isInserted = phase === 'inserted';
  const draftCopy = phase === 'casual' ? DRAFT_CASUAL : DRAFT_DEFAULT;

  return (
    <OnboardingShell
      progress={progress}
      onBack={onBack}
      onSkip={onContinue}
      title="Meet your voice assistant."
      titleAccent="voice assistant"
      subtitle="Two buttons on your keyboard — two superpowers."
      ctaLabel={isInserted ? 'Got it · Continue' : 'Continue'}
      onCta={onContinue}
      secondaryCtaLabel={onTryLive ? 'Try it live with your voice instead' : undefined}
      onSecondaryCta={onTryLive}
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerClassName="gap-3.5 pb-4">
        {/* 1-Glance Mic vs Wand mental model */}
        <View className="flex-row gap-2.5">
          <View className="flex-1 rounded-2xl border border-separator bg-secondarySystemGroupedBackground px-3.5 py-2.5">
            <View className="flex-row items-center gap-1.5">
              <SystemIcon name="mic.fill" mdName="Mic" size={14} color="brand" />
              <Text className="text-[13px] font-semibold text-primary">Mic</Text>
            </View>
            <Text className="mt-1 text-[12px] leading-[16px] text-secondaryLabel">
              Types exactly what you say
            </Text>
          </View>
          <View className="flex-1 rounded-2xl border border-primary/40 bg-primary/5 px-3.5 py-2.5">
            <View className="flex-row items-center gap-1.5">
              <SystemIcon name="wand.and.stars" mdName="WandSparkles" size={14} color="brand" />
              <Text className="text-[13px] font-semibold text-primary">Wand</Text>
            </View>
            <Text className="mt-1 text-[12px] leading-[16px] text-label">
              Writes or rewrites what you ask
            </Text>
          </View>
        </View>

        {/* Interactive Message + Keyboard Replica Stage */}
        <View className="overflow-hidden rounded-2xl border border-separator bg-secondarySystemGroupedBackground">
          <View className="border-b border-separator px-4 py-3.5">
            <View className="mb-1.5 flex-row items-center justify-between">
              <Text className="text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
                To: Sam
              </Text>
              {isInserted ? (
                <View className="flex-row items-center gap-1">
                  <SystemIcon
                    name="checkmark.circle.fill"
                    mdName="CheckCircle2"
                    size={13}
                    color="systemGreen"
                  />
                  <Text className="text-[12px] font-semibold text-systemGreen">Inserted</Text>
                </View>
              ) : null}
            </View>
            <Text
              accessibilityLiveRegion="polite"
              className={`min-h-[44px] text-[15px] leading-[21px] ${
                isInserted
                  ? 'font-medium text-label'
                  : isListening
                    ? 'text-primary'
                    : 'text-tertiaryLabel'
              }`}
            >
              {isInserted
                ? draftCopy
                : isListening
                  ? `“${LIVE_PROMPT}”`
                  : 'Tap the wand button below to see it draft a reply…'}
            </Text>
          </View>

          <View className="bg-secondarySystemBackground p-3.5">
            {isDraft ? (
              <View className="gap-3 rounded-xl border border-separator bg-secondarySystemGroupedBackground p-3.5">
                <View className="flex-row items-center justify-between">
                  <View className="flex-row items-center gap-1.5">
                    <SystemIcon name="sparkles" mdName="Sparkles" size={14} color="brand" />
                    <Text className="text-[12px] font-semibold text-primary">
                      {phase === 'casual' ? 'Assistant Draft · Casual' : 'Assistant Draft'}
                    </Text>
                  </View>
                  <Text className="text-[11px] text-tertiaryLabel">Tap ✓ to insert</Text>
                </View>
                <Text className="text-[14px] leading-[20px] text-label">{draftCopy}</Text>
                <View className="flex-row items-center gap-2 pt-0.5">
                  <Pressable
                    onPress={handleToggleCasual}
                    accessibilityRole="button"
                    className="flex-1 flex-row items-center justify-center gap-1.5 rounded-full bg-quaternarySystemFill px-3 py-2 active:opacity-75"
                  >
                    <SystemIcon name="sparkles" mdName="Sparkles" size={13} color="label" />
                    <Text className="text-[13px] font-semibold text-label">
                      {phase === 'casual' ? 'Original tone' : 'Make more casual'}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={handleInsert}
                    accessibilityRole="button"
                    accessibilityLabel="Insert draft"
                    className="flex-row items-center justify-center gap-1 rounded-full bg-primary px-4 py-2 active:opacity-80"
                  >
                    <SystemIcon name="checkmark" mdName="Check" size={14} color="#FFFFFF" />
                    <Text className="text-[13px] font-semibold text-white">Insert</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View className="gap-3">
                <View className="flex-row items-center justify-between">
                  <View className="rounded-full bg-secondarySystemGroupedBackground px-2.5 py-1">
                    <Text className="text-[11px] font-semibold text-secondaryLabel">EN</Text>
                  </View>
                  <Text className="text-[12px] font-medium text-secondaryLabel">
                    {isListening
                      ? 'Drafting your message…'
                      : isInserted
                        ? 'Tap the wand anytime in any app'
                        : '1. Tap the wand (top-right)'}
                  </Text>
                  <Pressable
                    onPress={handleWandTap}
                    disabled={isListening}
                    accessibilityRole="button"
                    accessibilityLabel="Try the voice assistant wand"
                    accessibilityState={{ busy: isListening, disabled: isListening }}
                    className="h-10 w-10 items-center justify-center rounded-full bg-primary active:opacity-80"
                  >
                    <SystemIcon
                      name="wand.and.stars"
                      mdName="WandSparkles"
                      size={18}
                      color="#FFFFFF"
                    />
                  </Pressable>
                </View>

                <View className="h-12 items-center justify-center">
                  {isListening ? (
                    <ActivityIndicator color={BRAND} />
                  ) : (
                    <View className="h-10 w-24 items-center justify-center rounded-full bg-primary/25">
                      <SystemIcon name="mic.fill" mdName="Mic" size={16} color="brand" />
                    </View>
                  )}
                </View>
              </View>
            )}
          </View>
        </View>
      </ScrollView>
    </OnboardingShell>
  );
}

/**
 * Single-turn live try (Option B): short zero-placeholder prompt, no forced second-turn loop,
 * and unlocks the wand in App Group storage *before* focusing the input so the keyboard never
 * reads a stale dimmed state on appearance.
 */
function LiveVoiceAgentView({
  progress,
  onBack,
  onContinue,
  onSwitchToPreview,
}: {
  progress: ReturnType<typeof useOnboardingStep>['progress'];
  onBack: () => void;
  onContinue: () => Promise<void>;
  onSwitchToPreview: () => void;
}): ReactElement {
  const input = useRef<TextInputInstance>(null);
  const draftArrived = useRef(false);
  const inserted = useRef(false);
  const [phase, setPhase] = useState<LivePhase>('start');
  const [value, setValue] = useState('');
  const [agentError, setAgentError] = useState<string | null>(null);
  const pulse = useSharedValue(0);
  const pulseStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 + pulse.value * 0.04 }] }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: pulse.value * 0.18 }));

  useEffect(() => {
    // Write App Group mirror keys first, then focus so the keyboard extension sees wand=applicable.
    const restoreAgent = enableOnboardingAgentTry();
    const restoreHints = hideKeyboardAgentHints();
    const focusTimer = setTimeout(() => input.current?.focus(), 60);
    return () => {
      clearTimeout(focusTimer);
      restoreAgent();
      restoreHints();
    };
  }, []);

  useEffect(() => {
    if (phase === 'start') return;
    pulse.value = withSequence(withTiming(1, { duration: 160 }), withTiming(0, { duration: 700 }));
    safeHaptics(phase === 'done' ? 'success' : 'light');
  }, [phase, pulse]);

  useEffect(() => {
    const subscription = addKeyboardStatusChangedListener((event) => {
      if (event.status === 'recording') {
        setPhase((current) => (current === 'start' ? 'asking' : current));
        setAgentError(null);
      } else if (event.status === 'agent_ready') {
        draftArrived.current = true;
        setPhase((current) => (current === 'done' ? current : 'ready'));
        setAgentError(null);
      } else if (event.status === 'agent_error') {
        if (inserted.current) return;
        setAgentError(event.error || 'agent_error');
        if (!draftArrived.current) Keyboard.dismiss();
      }
    });
    return () => subscription?.remove();
  }, []);

  const retryLive = (): void => {
    draftArrived.current = false;
    setAgentError(null);
    setPhase('start');
    setValue('');
    input.current?.focus();
  };

  const errorIsFinal = !!agentError && agentError in FINAL_ERROR_NOTES;
  const errorNote = agentError
    ? (FINAL_ERROR_NOTES[agentError] ??
      'The voice assistant couldn’t finish. Try again or return to the quick preview.')
    : null;

  return (
    <OnboardingShell
      progress={progress}
      onBack={onBack}
      onSkip={onContinue}
      title="Try your voice assistant."
      titleAccent="voice assistant"
      subtitle="Say what you want written — it drafts it for you in any app."
      ctaLabel="Continue"
      onCta={onContinue}
      secondaryCtaLabel={agentError && !errorIsFinal ? 'Try again' : 'Back to quick preview'}
      onSecondaryCta={agentError && !errorIsFinal ? retryLive : onSwitchToPreview}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-4 pb-4"
      >
        <Animated.View
          style={pulseStyle}
          className="flex-row items-center gap-3 overflow-hidden rounded-2xl bg-primary/5 p-4"
        >
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: BRAND }, flashStyle]}
          />
          <SystemIcon
            name={
              phase === 'done'
                ? 'checkmark.circle.fill'
                : phase === 'start'
                  ? 'wand.and.stars'
                  : 'sparkles'
            }
            mdName={
              phase === 'done' ? 'CheckCircle2' : phase === 'start' ? 'WandSparkles' : 'Sparkles'
            }
            size={20}
            color="brand"
          />
          <Text
            accessibilityLiveRegion="polite"
            className="flex-1 text-[15px] leading-[21px] text-label"
          >
            {phase === 'done'
              ? 'That’s your voice assistant.'
              : phase === 'ready'
                ? 'Like it? Tap ✓ to insert — or tap Ask for changes to tweak it.'
                : phase === 'asking'
                  ? `Say: “${LIVE_PROMPT}”`
                  : `Tap the wand button on the right of your keyboard and say: “${LIVE_PROMPT}”`}
          </Text>
        </Animated.View>

        {errorNote ? (
          <Text
            accessibilityRole="alert"
            className={`text-[14px] leading-[20px] ${
              errorIsFinal ? 'text-secondaryLabel' : 'text-systemRed'
            }`}
          >
            {errorNote}
          </Text>
        ) : null}

        <View className="rounded-2xl border border-separator bg-secondarySystemGroupedBackground px-4 pb-4 pt-3">
          <Text className="mb-2 text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
            To: Sam
          </Text>
          <TextInput
            ref={input}
            accessibilityLabel="Your message"
            value={value}
            onChangeText={(text) => {
              setValue(text);
              if (text.trim() && draftArrived.current && phase !== 'done') {
                inserted.current = true;
                setPhase('done');
                setAgentError(null);
                Keyboard.dismiss();
              }
            }}
            multiline
            placeholder="Your drafted message appears here"
            placeholderTextColor={iosColor('tertiaryLabel')}
            style={[styles.messageInput, { color: iosColor('label') }]}
            textAlignVertical="top"
            autoCorrect={false}
          />
        </View>
      </ScrollView>
    </OnboardingShell>
  );
}

const styles = StyleSheet.create({
  messageInput: {
    minHeight: 110,
    fontFamily: AppFont.regular,
    fontSize: 16,
    fontWeight: '400',
    lineHeight: 22,
  },
});
