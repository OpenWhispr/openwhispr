import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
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
import { hasRealAccountHistory } from '@/sync/syncIdentity';
import { addKeyboardStatusChangedListener } from '../../../../modules/app-group-storage/src';

type LivePhase = 'start' | 'asking' | 'ready' | 'done';

const LIVE_PROMPT = 'Tell Sam I’m running 10 minutes late.';
const EXAMPLE_DRAFT = 'Hey Sam, I’m running about 10 minutes late — see you soon!';

const FINAL_ERROR_NOTES: Record<string, string> = {
  account_required:
    'The live try isn’t available right now. Sign in at the end to use it in any app.',
  usage_limit: 'You’ve reached the weekly word limit. Try the voice assistant once it resets.',
};

/**
 * Teaches the voice assistant using the user's actual OpenWhispr keyboard:
 * opens the keyboard directly with the Wand key unlocked (`enableOnboardingAgentTry`),
 * walks through one crisp request → draft → insert turn, and falls back cleanly to a
 * static example only when live keyboard testing isn't available (e.g., skipped keyboard,
 * Local mode, or offline).
 */
export function VoiceAgentStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('voice-agent');
  const keyboardSkipped = useOnboardingStore((state) => state.keyboardSkipped);
  const { localSelected } = useOnboardingPracticeMode(!keyboardSkipped);
  const user = useAuthStore((state) => state.user);
  const isGuest = useAuthStore((state) => state.isGuest);
  const ensureSession = useAuthStore((state) => state.ensureAnonymousSession);
  const config = useConfigStore((state) => state.config);
  const [noHistory] = useState(() => !hasRealAccountHistory());
  const sessionPossible = !isGuest && noHistory;

  useEffect(() => {
    if (!keyboardSkipped && !localSelected && !user && sessionPossible) {
      void ensureSession();
    }
  }, [ensureSession, keyboardSkipped, localSelected, sessionPossible, user]);

  const input = useRef<TextInputInstance>(null);
  const draftArrived = useRef(false);
  const inserted = useRef(false);
  const [phase, setPhase] = useState<LivePhase>('start');
  const [value, setValue] = useState('');
  const [agentError, setAgentError] = useState<string | null>(null);

  const agentEnabled = isDictationAgentEnabled(config ?? { defaultMode: 'cloud' });
  const hasDraft = phase === 'ready' || phase === 'done';
  const liveAvailable =
    !keyboardSkipped && !localSelected && !!user && agentEnabled && (!agentError || hasDraft);
  const errorIsFinal = !!agentError && agentError in FINAL_ERROR_NOTES;

  const pulse = useSharedValue(0);
  const pulseStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 + pulse.value * 0.03 }] }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: pulse.value * 0.16 }));

  useEffect(() => {
    if (!liveAvailable) return;
    // Write App Group mirror keys before focusing so the keyboard extension sees wand=applicable.
    const restoreAgent = enableOnboardingAgentTry();
    const restoreHints = hideKeyboardAgentHints();
    const focusTimer = setTimeout(() => input.current?.focus(), 80);
    return () => {
      clearTimeout(focusTimer);
      restoreAgent();
      restoreHints();
    };
  }, [liveAvailable]);

  useEffect(() => {
    if (phase === 'start') return;
    pulse.value = withSequence(withTiming(1, { duration: 160 }), withTiming(0, { duration: 680 }));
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

  const retry = (): void => {
    draftArrived.current = false;
    inserted.current = false;
    setAgentError(null);
    setPhase('start');
    setValue('');
    setTimeout(() => input.current?.focus(), 60);
  };

  const errorNote = agentError
    ? (FINAL_ERROR_NOTES[agentError] ?? 'The voice assistant couldn’t finish. Try again.')
    : null;

  const fallbackNote = errorNote
    ? errorNote
    : keyboardSkipped
      ? 'Set up the OpenWhispr keyboard anytime to use the voice assistant in any app.'
      : !agentEnabled
        ? 'Voice assistant is turned off in Settings. Here’s how it works when enabled.'
        : localSelected
          ? 'The live try uses Cloud. Here’s an example of how it works.'
          : !isGuest && noHistory
            ? 'The live try needs a connection. Here’s an example instead.'
            : 'Sign in at the end to use the voice assistant in any app.';

  const instructionContent: ReactNode =
    phase === 'done' ? (
      'That’s your voice assistant.'
    ) : phase === 'ready' ? (
      'Like it? Tap ✓ to insert — or tap Ask for changes to tweak it.'
    ) : phase === 'asking' ? (
      `Say: “${LIVE_PROMPT}”`
    ) : (
      <>
        Tap the <SystemIcon name="wand.and.stars" mdName="WandSparkles" size={16} color="brand" />{' '}
        button on your keyboard and say: “{LIVE_PROMPT}”
      </>
    );

  return (
    <OnboardingShell
      progress={progress}
      onBack={goBack}
      onSkip={goNext}
      title="Try your voice assistant."
      titleAccent="voice assistant"
      subtitle="Tap the wand on your keyboard and ask it to write or rewrite anything — in any app."
      ctaLabel="Continue"
      onCta={goNext}
      secondaryCtaLabel={agentError && !errorIsFinal ? 'Retry' : undefined}
      onSecondaryCta={agentError && !errorIsFinal ? retry : undefined}
    >
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerClassName="gap-4 pb-4"
        >
          {liveAvailable ? (
            <>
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
                    phase === 'done'
                      ? 'CheckCircle2'
                      : phase === 'start'
                        ? 'WandSparkles'
                        : 'Sparkles'
                  }
                  size={20}
                  color={phase === 'done' ? 'systemGreen' : 'brand'}
                />
                <Text
                  accessibilityLiveRegion="polite"
                  accessibilityLabel={
                    phase === 'start' && !agentError
                      ? `Tap the voice assistant wand button on your keyboard and say: ${LIVE_PROMPT}`
                      : undefined
                  }
                  className="flex-1 text-[15px] leading-[21px] text-label"
                >
                  {agentError ? 'Tap ✓ to insert your draft.' : instructionContent}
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
                <View className="mb-2 flex-row items-center justify-between">
                  <Text className="text-[11px] font-bold uppercase tracking-wider text-tertiaryLabel">
                    To: Sam
                  </Text>
                  {phase === 'done' ? (
                    <View className="flex-row items-center gap-1 rounded-full bg-systemGreen px-2.5 py-0.5">
                      <SystemIcon name="checkmark" mdName="Check" size={11} color="white" />
                      <Text className="text-[11px] font-semibold text-white">Inserted</Text>
                    </View>
                  ) : null}
                </View>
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
            </>
          ) : (
            <>
              <Text
                accessibilityRole={agentError ? 'alert' : undefined}
                className={`text-[14px] leading-[20px] ${
                  agentError && !errorIsFinal ? 'text-systemRed' : 'text-secondaryLabel'
                }`}
              >
                {fallbackNote}
              </Text>
              <View className="rounded-2xl border border-separator bg-secondarySystemGroupedBackground p-4">
                <View className="flex-row items-center gap-2">
                  <SystemIcon name="wand.and.stars" mdName="WandSparkles" size={16} color="brand" />
                  <Text className="text-[13px] font-semibold text-secondaryLabel">You ask</Text>
                </View>
                <Text className="mt-2.5 text-[16px] leading-[22px] text-label">
                  “{LIVE_PROMPT}”
                </Text>
              </View>
              <View className="rounded-2xl bg-primary/5 p-4">
                <View className="flex-row items-center gap-2">
                  <SystemIcon name="sparkles" mdName="Sparkles" size={16} color="brand" />
                  <Text className="text-[13px] font-semibold text-secondaryLabel">
                    OpenWhispr drafts
                  </Text>
                </View>
                <Text className="mt-2.5 text-[16px] leading-[22px] text-label">
                  {EXAMPLE_DRAFT}
                </Text>
              </View>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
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
