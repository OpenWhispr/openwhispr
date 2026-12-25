import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  Keyboard,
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
import { useReducedMotionFlag } from '@/hooks/useMotion';
import { useOnboardingPracticeMode } from '@/hooks/useOnboardingPracticeMode';
import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useThemePalette } from '@/hooks/useThemePalette';
import { BRAND } from '@/config/colors';
import { AppFont } from '@/lib/fonts';
import { cloudAccessFor, voiceAssistantCanRun } from '@/lib/aiWorkflows';
import {
  enableOnboardingAgentTry,
  hideKeyboardAgentHints,
  readKeyboardAgentDraft,
} from '@/lib/keyboardAgentSync';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';
import { hasRealAccountHistory } from '@/sync/syncIdentity';
import {
  APP_GROUP_KEYS,
  AppGroupStorage,
  addKeyboardStatusChangedListener,
} from '../../../../modules/app-group-storage/src';
import { DEFAULT_FOLLOW_UP, draftPlaceholders, fillInInstruction } from './voiceAgentFollowUp';

type Phase = 'start' | 'asking' | 'first-draft' | 'refined' | 'done';

// What users say in the live try, and what the example shows when the live try can't run. The agent
// brackets every fact it isn't given (the landlord's name, the user's), and the follow-up names the
// ones the draft actually has.
const REQUEST = 'Write a message to my landlord asking if I can pay rent two days late.';
const EXAMPLE_DRAFT =
  'Hi, would it be okay if I paid this month’s rent two days late? Thanks for understanding.';
const INSERT = 'Tap ✓ to insert it.';

// The field is focused on arrival, so the first instruction points straight at the keyboard's agent
// button, drawn with the same glyph the keyboard uses.
const INSTRUCTIONS: Record<Exclude<Phase, 'first-draft' | 'refined'>, ReactNode> = {
  start: (
    <>
      Tap the <SystemIcon name="wand.and.stars" mdName="WandSparkles" size={17} color="brand" />{' '}
      button on your keyboard.
    </>
  ),
  asking: `Say: “${REQUEST}”`,
  done: 'That’s your voice assistant.',
};

// After a draft, the instruction names the placeholders it still has.
function draftInstruction(refined: boolean, placeholders: string[]): string {
  if (placeholders.length) return fillInInstruction(placeholders, refined);
  return refined ? INSERT : DEFAULT_FOLLOW_UP;
}

// Errors a retry can't clear: the server wants an account (the free tries are used up, the guest
// word quota is spent, or the server has no live try yet; only an account clears it) or the weekly
// word limit is reached (only its reset clears it).
const FINAL_ERROR_NOTES: Record<string, string> = {
  account_required: 'The live try isn’t available. Sign in at the end to use the voice assistant.',
  usage_limit:
    'You’ve reached the weekly word limit. Try the voice assistant again once it resets.',
};

export function VoiceAgentStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('voice-agent');
  const { palette } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const keyboardSkipped = useOnboardingStore((state) => state.keyboardSkipped);
  const { localSelected } = useOnboardingPracticeMode(!keyboardSkipped);
  const user = useAuthStore((state) => state.user);
  const isGuest = useAuthStore((state) => state.isGuest);
  const ensureSession = useAuthStore((state) => state.ensureAnonymousSession);
  const config = useConfigStore((state) => state.config);
  // As on the dictation step: a guest, or a device with account history, never gets a session here.
  const [noHistory] = useState(() => !hasRealAccountHistory());
  const sessionPossible = !isGuest && noHistory;

  useEffect(() => {
    if (!keyboardSkipped && !localSelected && !user && sessionPossible) {
      void ensureSession();
    }
  }, [ensureSession, keyboardSkipped, localSelected, sessionPossible, user]);

  const input = useRef<TextInputInstance>(null);
  const retryFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftsReady = useRef(0);
  const lastDraftAt = useRef<string | undefined>(undefined);
  // Once a draft is inserted the step is finished, so a later agent error (another regenerate, a
  // refused try) must not take it away.
  const inserted = useRef(false);
  const [phase, setPhase] = useState<Phase>('start');
  const [value, setValue] = useState('');
  const [placeholders, setPlaceholders] = useState<string[]>([]);
  const [agentError, setAgentError] = useState<string | null>(null);

  const effectiveConfig = config ?? { defaultMode: 'cloud' as const };
  const agentAccess = user?.isAnonymous ? 'account' : cloudAccessFor(user);
  const agentEnabled = voiceAssistantCanRun(effectiveConfig, 'cloud', agentAccess);
  // A failed refinement leaves the earlier draft on the keyboard's card, so the field stays up for
  // inserting it.
  const hasDraft = phase === 'first-draft' || phase === 'refined';
  const liveAvailable =
    !keyboardSkipped && !localSelected && !!user && agentEnabled && (!agentError || hasDraft);
  const errorIsFinal = !!agentError && agentError in FINAL_ERROR_NOTES;

  const pulse = useSharedValue(0);
  const pulseStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 + pulse.value * 0.04 }] }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: pulse.value * 0.18 }));

  const draftText = hasDraft ? draftInstruction(phase === 'refined', placeholders) : null;

  // Write App Group mirror keys before focusing so the keyboard extension sees wand=applicable
  // and hides its own generic example hints while onboarding coaches each step.
  useEffect(() => {
    if (!liveAvailable) return;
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
    return () => {
      if (retryFocusTimerRef.current) clearTimeout(retryFocusTimerRef.current);
    };
  }, []);

  // Eyes are on the keyboard during the try, so each new instruction pulses the card and taps the
  // phone to draw them back up. A new draft can change it without changing the phase.
  useEffect(() => {
    if (phase === 'start') return;
    if (!reducedMotion) {
      pulse.value = withSequence(
        withTiming(1, { duration: 160 }),
        withTiming(0, { duration: 700 }),
      );
    }
    safeHaptics(phase === 'done' ? 'success' : 'light');
  }, [phase, draftText, pulse, reducedMotion]);

  useEffect(() => {
    const subscription = addKeyboardStatusChangedListener((event) => {
      if (event.status === 'recording') {
        setPhase((current) => (current === 'start' ? 'asking' : current));
        setAgentError(null);
      } else if (event.status === 'agent_ready') {
        // The native module emits each status directly and again from its own Darwin notification;
        // both copies carry the same updatedAtMs.
        if (event.updatedAtMs && event.updatedAtMs === lastDraftAt.current) return;
        lastDraftAt.current = event.updatedAtMs;
        draftsReady.current += 1;
        setPlaceholders(draftPlaceholders(readKeyboardAgentDraft() ?? ''));
        const next: Phase = draftsReady.current >= 2 ? 'refined' : 'first-draft';
        setPhase((current) => (current === 'done' ? current : next));
        setAgentError(null);
      } else if (event.status === 'agent_error') {
        if (inserted.current) return;
        setAgentError(event.error || 'agent_error');
        if (draftsReady.current === 0) Keyboard.dismiss();
      }
    });
    return () => subscription?.remove();
  }, []);

  const retry = (): void => {
    const alreadyLive = liveAvailable;
    draftsReady.current = 0;
    lastDraftAt.current = undefined;
    inserted.current = false;
    // Clear any lingering review card on the keyboard so a fresh wand turn starts cleanly.
    AppGroupStorage?.removeItem?.(APP_GROUP_KEYS.KEYBOARD_AGENT_RESULT);
    AppGroupStorage?.setKeyboardStatus?.('idle', null);
    setAgentError(null);
    setPhase('start');
    setValue('');
    if (alreadyLive) {
      if (retryFocusTimerRef.current) clearTimeout(retryFocusTimerRef.current);
      retryFocusTimerRef.current = setTimeout(() => {
        retryFocusTimerRef.current = null;
        input.current?.focus();
      }, 60);
    }
  };

  const errorNote = agentError
    ? (FINAL_ERROR_NOTES[agentError] ??
      (hasDraft
        ? 'The change didn’t go through. You can still insert this draft.'
        : 'The voice assistant couldn’t finish. Try again or skip for now.'))
    : null;

  const fallbackNote = errorNote
    ? errorNote
    : keyboardSkipped
      ? 'Set up the OpenWhispr keyboard anytime to use the voice assistant in any app.'
      : !agentEnabled
        ? 'Voice assistant is turned off in Settings. Here’s an example of how it works.'
        : localSelected
          ? 'The voice assistant uses Cloud. Here’s an example instead.'
          : !isGuest && noHistory
            ? 'The voice assistant needs a connection. Here’s an example instead.'
            : 'The voice assistant needs an account. Here’s an example instead.';

  return (
    <OnboardingShell
      progress={progress}
      onBack={goBack}
      onSkip={goNext}
      title="Meet your voice assistant."
      titleAccent="voice assistant"
      subtitle="Say what you need, and it writes it for you in any app."
      ctaLabel="Continue"
      onCta={goNext}
      secondaryCtaLabel={agentError && !errorIsFinal ? 'Retry' : undefined}
      onSecondaryCta={agentError && !errorIsFinal ? retry : undefined}
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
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
                name={phase === 'done' ? 'checkmark.circle.fill' : 'sparkles'}
                mdName={phase === 'done' ? 'CheckCircle2' : 'Sparkles'}
                size={20}
                color={phase === 'done' ? 'systemGreen' : 'brand'}
              />
              <Text
                accessibilityLiveRegion="polite"
                accessibilityLabel={
                  phase === 'start' && !agentError
                    ? 'Tap the voice assistant button, the wand, on your keyboard.'
                    : undefined
                }
                className="flex-1 text-[16px] leading-[22px] text-label"
              >
                {/* A failed change leaves the earlier draft on the keyboard's card, ready to insert. */}
                {agentError ? INSERT : hasDraft ? draftText : INSTRUCTIONS[phase]}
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
                  To: Landlord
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
                  // Only an inserted agent draft finishes the try; plain dictation into the field
                  // doesn't count.
                  if (text.trim() && draftsReady.current > 0 && phase !== 'done') {
                    inserted.current = true;
                    setPhase('done');
                    setAgentError(null);
                    Keyboard.dismiss();
                  }
                }}
                multiline
                placeholder="Your draft appears here"
                placeholderTextColor={palette.textTertiary}
                style={[styles.messageInput, { color: palette.textPrimary }]}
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
                <SystemIcon name="mic.fill" mdName="Mic" size={18} color="brand" />
                <Text className="text-[13px] font-semibold text-secondaryLabel">
                  Example request
                </Text>
              </View>
              <Text className="mt-3 text-[17px] leading-[24px] text-label">“{REQUEST}”</Text>
            </View>
            <View className="rounded-2xl bg-primary/5 p-4">
              <View className="flex-row items-center gap-2">
                <SystemIcon name="sparkles" mdName="Sparkles" size={18} color="brand" />
                <Text className="text-[13px] font-semibold text-secondaryLabel">
                  Example response
                </Text>
              </View>
              <Text className="mt-3 text-[17px] leading-[24px] text-label">{EXAMPLE_DRAFT}</Text>
            </View>
          </>
        )}
      </ScrollView>
    </OnboardingShell>
  );
}

const styles = StyleSheet.create({
  messageInput: {
    minHeight: 120,
    fontFamily: AppFont.regular,
    fontSize: 16,
    fontWeight: '400',
    lineHeight: 22,
  },
});
