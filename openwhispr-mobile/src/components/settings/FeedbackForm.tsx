import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { Button } from '@/components/ui/Button';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { useThemePalette } from '@/hooks/useThemePalette';
import { isAccountRequiredError } from '@/lib/accountRequiredError';
import {
  encodeScreenshot,
  MAX_MESSAGE_LENGTH,
  MAX_SCREENSHOTS,
  pickScreenshotAssets,
  ScreenshotError,
  sendFeedback,
  type FeedbackSubmitResult,
} from '@/lib/feedbackApi';
import { AppFont } from '@/lib/fonts';
import {
  FEEDBACK_DIAGNOSTIC_KEYS,
  SUPPORT_EMAIL,
  type FeedbackDiagnostics,
  type FeedbackKind,
} from '@/lib/support';
import { safeHaptics } from '@/lib/utils';

interface Screenshot {
  id: string;
  content: string;
}

const KIND_OPTIONS = [
  { value: 'problem' as const, label: 'Problem', testID: 'feedback-tab-problem' },
  { value: 'idea' as const, label: 'Idea', testID: 'feedback-tab-idea' },
];

const COPY: Record<
  FeedbackKind,
  {
    title: string;
    description: string;
    placeholder: string;
    send: string;
    sentTitle: string;
  }
> = {
  problem: {
    title: 'Report a problem',
    description: 'Tell us what happened. A person reads every report and replies by email.',
    placeholder: 'What happened, what you expected, and what you tried',
    send: 'Send report',
    sentTitle: 'Thanks, your report is with us.',
  },
  idea: {
    title: 'Suggest an idea',
    description: "What would make OpenWhispr more useful? Tell us what you'd use it for.",
    placeholder: "What you'd like OpenWhispr to do, and what it would help you with",
    send: 'Send idea',
    sentTitle: 'Thanks, your idea is with us.',
  },
};

const DETAIL_LABELS: Record<(typeof FEEDBACK_DIAGNOSTIC_KEYS)[number], string> = {
  appVersion: 'App version',
  os: 'System',
  locale: 'Language',
  transcription: 'Speech to Text',
  cleanup: 'AI cleanup',
  plan: 'Plan',
};

function submitErrorMessage(status: Exclude<FeedbackSubmitResult['status'], 'sent'>): string {
  switch (status) {
    case 'rate_limited':
      return `You've sent a lot of feedback today. Try again later, or email ${SUPPORT_EMAIL}.`;
    case 'payload_too_large':
      return 'Your screenshots are too large to send together. Try removing one and sending again.';
    case 'email_not_verified':
      return `Verify your email address to send feedback from here, or email ${SUPPORT_EMAIL}.`;
    case 'session_expired':
      return `Your session has expired. Sign in again, or email ${SUPPORT_EMAIL}.`;
    case 'failed':
      return "We couldn't send that. Check your connection and try again.";
  }
}

export function FeedbackForm({
  email,
  diagnostics,
  onEmailNotVerified,
  onEmailSupport,
}: {
  email: string;
  diagnostics: FeedbackDiagnostics;
  onEmailNotVerified?: () => void;
  onEmailSupport?: () => void;
}) {
  const { palette } = useThemePalette();
  const [kind, setKind] = useState<FeedbackKind>('problem');
  const [sentKind, setSentKind] = useState<FeedbackKind>('problem');
  const [message, setMessage] = useState('');
  const [screenshots, setScreenshots] = useState<Screenshot[]>([]);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  const [status, setStatus] = useState<'editing' | 'sending' | 'sent'>('editing');
  const [error, setError] = useState<string | null>(null);
  const [showAuthRecovery, setShowAuthRecovery] = useState(false);
  const [encoding, setEncoding] = useState(0);

  // Incremented when a draft is sent or reset so in-flight screenshot work never joins the next draft.
  const draftRef = useRef(0);
  const pickingRef = useRef(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isSending = status === 'sending';

  const handleAddScreenshots = async (): Promise<void> => {
    if (pickingRef.current || sendingRef.current) return;
    const remaining = Math.max(0, MAX_SCREENSHOTS - screenshots.length - encoding);
    if (remaining === 0) return;

    const forDraft = draftRef.current;
    pickingRef.current = true;
    let assets;
    try {
      assets = await pickScreenshotAssets(remaining);
    } catch {
      if (mountedRef.current && draftRef.current === forDraft) {
        setError("Couldn't open that photo. Try another image from your library.");
      }
      return;
    } finally {
      pickingRef.current = false;
    }

    if (!mountedRef.current || draftRef.current !== forDraft || assets.length === 0) return;
    setError(null);
    setEncoding((count) => count + assets.length);

    for (const asset of assets) {
      try {
        const content = await encodeScreenshot(asset);
        if (!mountedRef.current || draftRef.current !== forDraft) continue;
        setScreenshots((current) =>
          current.length < MAX_SCREENSHOTS
            ? [...current, { id: Crypto.randomUUID(), content }]
            : current,
        );
      } catch (cause) {
        if (!mountedRef.current || draftRef.current !== forDraft) continue;
        setError(
          cause instanceof ScreenshotError && cause.reason === 'tooLarge'
            ? 'That screenshot is too large to send. Try a smaller one.'
            : "That image couldn't be read. Try a PNG or JPEG.",
        );
      } finally {
        if (mountedRef.current) {
          setEncoding((count) => Math.max(0, count - 1));
        }
      }
    }
  };

  const handleSubmit = async (): Promise<void> => {
    const trimmed = message.trim();
    if (!trimmed || encoding > 0 || sendingRef.current) return;
    const submittedKind = kind;
    sendingRef.current = true;
    safeHaptics('medium');
    setStatus('sending');
    setError(null);
    setShowAuthRecovery(false);

    try {
      const result = await sendFeedback({
        kind: submittedKind,
        message: trimmed,
        diagnostics: submittedKind === 'problem' && includeDiagnostics ? diagnostics : undefined,
        screenshots: screenshots.map(({ content }) => content),
      });
      if (!mountedRef.current) return;

      if (result.status === 'sent') {
        safeHaptics('success');
        draftRef.current += 1;
        setSentKind(submittedKind);
        setStatus('sent');
        return;
      }

      if (result.status === 'email_not_verified') {
        onEmailNotVerified?.();
      }
      if (result.status === 'session_expired') {
        setShowAuthRecovery(true);
      }
      safeHaptics('error');
      setError(submitErrorMessage(result.status));
      setStatus('editing');
    } catch (cause) {
      if (!mountedRef.current) return;
      safeHaptics('error');
      if (isAccountRequiredError(cause)) {
        setShowAuthRecovery(true);
        setError(`Sign in to send feedback from here, or email ${SUPPORT_EMAIL}.`);
      } else {
        setError("We couldn't send that. Check your connection and try again.");
      }
      setStatus('editing');
    } finally {
      sendingRef.current = false;
    }
  };

  const handleReset = (): void => {
    safeHaptics('selection');
    draftRef.current += 1;
    setMessage('');
    setScreenshots([]);
    setError(null);
    setShowAuthRecovery(false);
    setStatus('editing');
  };

  const copy = COPY[kind];

  if (status === 'sent') {
    return (
      <View testID="feedback-sent-state" className="gap-3 p-4">
        <View className="flex-row items-start gap-3">
          <View className="mt-0.5 h-8 w-8 items-center justify-center rounded-full bg-green-solid/15">
            <SystemIcon name="checkmark" mdName="Check" size={16} color="greenSolid" />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-[15px] font-semibold text-label">{COPY[sentKind].sentTitle}</Text>
            <Text className="text-[13px] leading-[18px] text-secondaryLabel">
              {`A person will reply to ${email}, usually within one business day. To add anything, just reply to that email.`}
            </Text>
          </View>
        </View>
        <View className="flex-row ps-11">
          <Button variant="secondary" size="sm" onPress={handleReset}>
            Send another
          </Button>
        </View>
      </View>
    );
  }

  const detailRows = FEEDBACK_DIAGNOSTIC_KEYS.flatMap((key) => {
    const value = diagnostics[key];
    return value ? [{ key, label: DETAIL_LABELS[key], value }] : [];
  });

  return (
    <View className="gap-4 p-4">
      <View pointerEvents={isSending ? 'none' : 'auto'} className={isSending ? 'opacity-60' : ''}>
        <SegmentedControl
          options={KIND_OPTIONS}
          value={kind}
          itemAccessibilityRole="tab"
          onChange={(next) => {
            if (isSending) return;
            safeHaptics('selection');
            setKind(next);
          }}
        />
      </View>

      <View className="gap-1">
        <Text className="text-[15px] font-semibold text-label">{copy.title}</Text>
        <Text className="text-[13px] leading-[18px] text-secondaryLabel">{copy.description}</Text>
      </View>

      <TextInput
        testID="feedback-message-input"
        value={message}
        onChangeText={setMessage}
        editable={!isSending}
        maxLength={MAX_MESSAGE_LENGTH}
        multiline
        textAlignVertical="top"
        placeholder={copy.placeholder}
        placeholderTextColor={palette.textTertiary}
        accessibilityLabel={copy.title}
        className="min-h-[132px] rounded-[12px] border border-border-default bg-surface-secondary px-3.5 py-3 text-[15px] leading-[22px] text-label"
        style={styles.messageInput}
      />

      <View className="flex-row flex-wrap items-center gap-3">
        {screenshots.map((screenshot, index) => (
          <View
            key={screenshot.id}
            testID={`feedback-screenshot-${index}`}
            style={styles.thumbnail}
            className="relative h-16 w-16 overflow-hidden rounded-[10px] border border-border-default bg-surface-tertiary"
          >
            <Image
              source={{ uri: `data:image/jpeg;base64,${screenshot.content}` }}
              contentFit="cover"
              style={StyleSheet.absoluteFill}
            />
            <Pressable
              testID={`feedback-remove-screenshot-${index}`}
              accessibilityRole="button"
              accessibilityLabel={`Remove screenshot ${index + 1}`}
              disabled={isSending}
              hitSlop={12}
              onPress={() => {
                safeHaptics('selection');
                setScreenshots((current) => current.filter(({ id }) => id !== screenshot.id));
              }}
              className="absolute end-1 top-1 h-5 w-5 items-center justify-center rounded-full bg-surface-primary/90"
            >
              <SystemIcon name="xmark" mdName="X" size={11} color="label" />
            </Pressable>
          </View>
        ))}

        {screenshots.length + encoding < MAX_SCREENSHOTS ? (
          <Pressable
            testID="feedback-add-screenshot"
            accessibilityRole="button"
            disabled={isSending}
            onPress={() => {
              safeHaptics('selection');
              handleAddScreenshots().catch(() => {});
            }}
            style={styles.addScreenshotButton}
            className={`h-10 flex-row items-center gap-2 rounded-full border border-border-default bg-surface-tertiary px-4 active:opacity-75 ${
              isSending ? 'opacity-50' : ''
            }`}
          >
            <SystemIcon name="photo.badge.plus" mdName="ImagePlus" size={16} color="label" />
            <Text className="text-[14px] font-medium text-label">Add screenshot</Text>
          </Pressable>
        ) : null}

        {encoding > 0 ? <ActivityIndicator size="small" color={palette.textSecondary} /> : null}
      </View>

      {kind === 'problem' ? (
        <View className="gap-2.5">
          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-[14px] font-medium text-label">
                Include app version, OS and setup summary
              </Text>
              <Text className="text-[12px] leading-[17px] text-secondaryLabel">
                Helps us reproduce it. Never your notes, transcripts, audio or API keys.
              </Text>
            </View>
            <SettingsSwitch
              testID="feedback-diagnostics-switch"
              accessibilityLabel="Include app version, OS and setup summary"
              disabled={isSending}
              value={includeDiagnostics}
              onValueChange={(next) => {
                safeHaptics('selection');
                setIncludeDiagnostics(next);
              }}
            />
          </View>

          {includeDiagnostics && detailRows.length > 0 ? (
            <View className="gap-2">
              <Pressable
                testID="feedback-toggle-details"
                accessibilityRole="button"
                accessibilityState={{ expanded: showDetails }}
                hitSlop={6}
                onPress={() => {
                  safeHaptics('selection');
                  setShowDetails((shown) => !shown);
                }}
                className="self-start active:opacity-70"
              >
                <Text className="text-[13px] font-medium text-brand-text">
                  {showDetails ? 'Hide details' : 'Show details'}
                </Text>
              </Pressable>

              {showDetails ? (
                <View
                  testID="feedback-diagnostics-details"
                  style={styles.detailsCard}
                  className="rounded-[12px] border border-border-default bg-surface-secondary px-3.5 py-2"
                >
                  {detailRows.map((row, index) => (
                    <View
                      key={row.key}
                      className={`flex-row items-center justify-between gap-3 py-2 ${
                        index > 0 ? 'border-t border-border-default' : ''
                      }`}
                    >
                      <Text className="text-[13px] text-secondaryLabel">{row.label}</Text>
                      <Text
                        numberOfLines={1}
                        className="min-w-0 flex-1 text-right text-[13px] font-medium text-label"
                      >
                        {row.value}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {error ? (
        <View className="gap-2">
          <Text
            testID="feedback-error"
            accessibilityRole="alert"
            className="text-[13px] text-red-text"
          >
            {error}
          </Text>
          {showAuthRecovery ? (
            <View testID="feedback-auth-recovery" className="flex-row flex-wrap gap-2">
              <Button
                testID="feedback-reauth-button"
                variant="secondary"
                size="sm"
                onPress={() => {
                  safeHaptics('selection');
                  router.push('/auth?returnTo=help');
                }}
              >
                Sign in
              </Button>
              {onEmailSupport ? (
                <Button
                  testID="feedback-fallback-email-button"
                  variant="secondary"
                  size="sm"
                  onPress={onEmailSupport}
                >
                  Email support
                </Button>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="gap-2 pt-1">
        <Button
          testID="feedback-submit-button"
          loading={isSending}
          disabled={!message.trim() || encoding > 0}
          onPress={() => {
            handleSubmit().catch(() => {});
          }}
        >
          {copy.send}
        </Button>
        <Text className="text-center text-[12px] text-secondaryLabel">
          {`We'll reply to ${email}`}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  messageInput: {
    fontFamily: AppFont.regular,
    borderCurve: 'continuous',
  },
  thumbnail: {
    borderCurve: 'continuous',
  },
  addScreenshotButton: {
    borderCurve: 'continuous',
  },
  detailsCard: {
    borderCurve: 'continuous',
  },
});
