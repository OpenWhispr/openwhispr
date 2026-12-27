import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { router, useFocusEffect } from 'expo-router';
import { FeedbackForm } from '@/components/settings/FeedbackForm';
import { Button } from '@/components/ui/Button';
import { DiscordMark } from '@/components/ui/DiscordMark';
import { GitHubMark } from '@/components/ui/GitHubMark';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { requiresRealAccount } from '@/lib/accountAccess';
import { buildFeedbackDiagnostics } from '@/lib/feedbackApi';
import { openExternal, openMail } from '@/lib/openExternal';
import {
  DISCORD_URL,
  githubIssueUrl,
  HELP_CENTER_URL,
  SUPPORT_EMAIL,
  supportEmailDraft,
  supportGmailComposeUrl,
} from '@/lib/support';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useUsageStore } from '@/store/useUsageStore';

const COPIED_MS = 2000;

function ExternalLinkIcon() {
  return <SystemIcon name="arrow.up.right" mdName="ExternalLink" size={14} color="tertiaryLabel" />;
}

export default function HelpScreen() {
  const user = useAuthStore((state) => state.user);
  const refreshSession = useAuthStore((state) => state.refreshSession);
  const usage = useUsageStore((state) => state.usage);
  const loadUsage = useUsageStore((state) => state.load);
  const config = useConfigStore((state) => state.config);
  const activeMode = useProcessingModeStore((state) => state.activeMode);

  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appStateRef = useRef<string | null | undefined>(AppState.currentState);

  const isRealAccount = !requiresRealAccount(user);
  const isAnonymous = user?.isAnonymous === true;
  const needsEmailVerification = isRealAccount && !user?.emailVerified;
  const formEmail = isRealAccount && user?.emailVerified && user?.email ? user.email : '';

  useEffect(() => {
    if (user) loadUsage().catch(() => {});
  }, [user, loadUsage]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Re-check session status when returning to this screen so verifying email in the mail app
  // unlocks the in-app form without requiring an app restart.
  useFocusEffect(
    useCallback(() => {
      if (needsEmailVerification) {
        refreshSession().catch(() => {});
      }
    }, [needsEmailVerification, refreshSession]),
  );

  useEffect(() => {
    if (!needsEmailVerification) return;
    appStateRef.current = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const wasBackground = appStateRef.current === 'background';
      appStateRef.current = nextState;
      if (wasBackground && nextState === 'active') {
        refreshSession().catch(() => {});
      }
    });
    return () => subscription.remove();
  }, [needsEmailVerification, refreshSession]);

  const diagnostics = useMemo(
    () => buildFeedbackDiagnostics({ config, activeMode, user, usage }),
    [config, activeMode, user, usage],
  );

  const handleEmailSupport = useCallback(async () => {
    safeHaptics('selection');
    const { subject, body } = supportEmailDraft(diagnostics);
    const opened = await openMail(SUPPORT_EMAIL, subject, body, { silentOnFailure: true });
    if (!opened) {
      await openExternal(
        supportGmailComposeUrl(diagnostics),
        `No email app is available. Email us at ${SUPPORT_EMAIL}.`,
      );
    }
  }, [diagnostics]);

  const handleCopyAddress = useCallback(async () => {
    try {
      await Clipboard.setStringAsync(SUPPORT_EMAIL);
      safeHaptics('success');
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      safeHaptics('error');
    }
  }, []);

  const fallbackDescription = needsEmailVerification
    ? `Verify your email address to send it from here, or write to ${SUPPORT_EMAIL}. Your app version and OS go into the draft for you.`
    : isAnonymous
      ? `Create an account to send it from here, or write to ${SUPPORT_EMAIL}. Your app version and OS go into the draft for you.`
      : `Sign in to send it from here, or write to ${SUPPORT_EMAIL}. Your app version and OS go into the draft for you.`;

  return (
    <SettingsScreen automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled">
      <Text className="mb-4 px-6 text-[14px] leading-[20px] text-secondaryLabel">
        Report a problem, suggest an idea, or find an answer.
      </Text>

      <SettingsSection>
        <SettingsRow
          iconStyle="line"
          icon="book"
          mdIcon="BookOpen"
          title="Help Center"
          description="Guides and answers to the questions we hear most."
          rightElement={<ExternalLinkIcon />}
          showChevron={false}
          onPress={() => {
            safeHaptics('selection');
            openExternal(HELP_CENTER_URL).catch(() => {});
          }}
        />
      </SettingsSection>

      <SettingsSection title="Send Feedback">
        {formEmail ? (
          <FeedbackForm
            email={formEmail}
            diagnostics={diagnostics}
            onEmailNotVerified={() => {
              refreshSession().catch(() => {});
            }}
            onEmailSupport={() => {
              handleEmailSupport().catch(() => {});
            }}
          />
        ) : (
          <View testID="help-email-fallback" className="gap-4 p-4">
            <View className="gap-1">
              <Text className="text-[15px] font-semibold text-label">Email us your feedback</Text>
              <Text className="text-[13px] leading-[19px] text-secondaryLabel">
                {fallbackDescription}
              </Text>
            </View>
            <View className="gap-2.5">
              <Button
                testID="help-email-support-button"
                onPress={() => {
                  handleEmailSupport().catch(() => {});
                }}
              >
                Email support
              </Button>
              <View className="flex-row flex-wrap gap-2.5">
                <Button
                  testID="help-copy-address-button"
                  variant="secondary"
                  size="sm"
                  className="min-w-[132px] flex-1"
                  onPress={() => {
                    handleCopyAddress().catch(() => {});
                  }}
                >
                  {copied ? 'Copied' : 'Copy address'}
                </Button>
                {!isRealAccount ? (
                  <Button
                    testID="help-sign-in-button"
                    variant="secondary"
                    size="sm"
                    className="min-w-[132px] flex-1"
                    onPress={() => {
                      safeHaptics('selection');
                      router.push('/auth?returnTo=help');
                    }}
                  >
                    {isAnonymous ? 'Create account' : 'Sign in'}
                  </Button>
                ) : null}
              </View>
            </View>
          </View>
        )}
      </SettingsSection>

      <SettingsSection title="Community">
        <SettingsRow
          iconStyle="line"
          iconElement={<GitHubMark size={20} />}
          title="Open an issue on GitHub"
          description="For technical bugs with logs or steps. Your version and OS are filled in."
          rightElement={<ExternalLinkIcon />}
          showChevron={false}
          onPress={() => {
            safeHaptics('selection');
            openExternal(githubIssueUrl(diagnostics)).catch(() => {});
          }}
        />
        <SettingsRow
          iconStyle="line"
          iconElement={<DiscordMark size={20} />}
          title="Discord community"
          description="Ask questions and see how other people use OpenWhispr."
          rightElement={<ExternalLinkIcon />}
          showChevron={false}
          onPress={() => {
            safeHaptics('selection');
            openExternal(DISCORD_URL).catch(() => {});
          }}
        />
      </SettingsSection>
    </SettingsScreen>
  );
}
