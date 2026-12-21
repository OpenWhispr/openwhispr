import { useOnboardingStep } from '@/hooks/useOnboardingStep';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  useColorScheme,
  View,
  type TextInputInstance,
} from 'react-native';
import * as AppleAuthentication from 'expo-apple-authentication';
import { OnboardingShell } from '@/components/onboarding/OnboardingShell';
import { Button } from '@/components/ui/Button';
import { GoogleMark } from '@/components/ui/GoogleMark';
import { MicrosoftMark } from '@/components/ui/MicrosoftMark';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { BRAND, iosColor } from '@/config/colors';
import { AppFont } from '@/lib/fonts';
import { checkUserExists } from '@/lib/authClient';
import { describeOnboardingError } from '@/lib/onboardingErrors';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useOnboardingStore } from '@/store/useOnboardingStore';

type EmailAuthMode = null | 'signin' | 'signup';

const TERMS_URL = 'https://openwhispr.com/terms';
const PRIVACY_URL = 'https://openwhispr.com/privacy';

// Account creation runs on an anonymous session, so "signed in" here has to
// mean a *real* account — otherwise the step would end the moment it mounted.
export function CreateAccountStep(): ReactElement {
  const { goNext, goBack, progress } = useOnboardingStep('create-account');
  const isDark = useColorScheme() === 'dark';
  const selectedMode = useOnboardingStore((s) => s.selectedMode);
  const user = useAuthStore((s) => s.user);
  const isGuest = useAuthStore((s) => s.isGuest);
  const isLoading = useAuthStore((s) => s.isLoading);
  const loadingProvider = useAuthStore((s) => s.loadingProvider);
  const authError = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);
  const signIn = useAuthStore((s) => s.signIn);
  const signUp = useAuthStore((s) => s.signUp);
  const signInWithApple = useAuthStore((s) => s.signInWithApple);
  const signInWithGoogle = useAuthStore((s) => s.signInWithGoogle);
  const signInWithMicrosoft = useAuthStore((s) => s.signInWithMicrosoft);
  const continueAsGuest = useAuthStore((s) => s.continueAsGuest);

  const hasContinuedRef = useRef(false);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isAppleAvailable, setIsAppleAvailable] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [emailMode, setEmailMode] = useState<EmailAuthMode>(null);
  const [isCheckingEmail, setIsCheckingEmail] = useState(false);
  const passwordRef = useRef<TextInputInstance>(null);
  const nameRef = useRef<TextInputInstance>(null);

  // Guests who switched to Cloud during Local download still need a chance to sign in here.
  const shouldAutoAdvance = Boolean(
    (user && !user.isAnonymous) || (isGuest && selectedMode !== 'cloud'),
  );

  // Clear any stale auth error left over from an earlier modal attempt (e.g. Welcome Sign In).
  useEffect(() => {
    clearError();
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    };
  }, [clearError]);

  useEffect(() => {
    if (shouldAutoAdvance) return;
    let active = true;
    AppleAuthentication.isAvailableAsync()
      .then((available) => {
        if (active) setIsAppleAvailable(available);
      })
      .catch(() => {
        if (active) setIsAppleAvailable(false);
      });
    return () => {
      active = false;
    };
  }, [shouldAutoAdvance]);

  const continueOnce = useCallback(async (): Promise<void> => {
    if (hasContinuedRef.current) return;
    hasContinuedRef.current = true;
    try {
      await goNext();
    } catch (error) {
      hasContinuedRef.current = false;
      setAdvanceError(describeOnboardingError(error, 'Could not save your progress. Try again.'));
    }
  }, [goNext]);

  useEffect(() => {
    if (shouldAutoAdvance) void continueOnce();
  }, [continueOnce, shouldAutoAdvance]);

  // Keep an anonymous session alive across the skip; when no session exists, guest mode lets
  // the user through cleanly (or advances if already a guest).
  const handleSkip = useCallback(async () => {
    safeHaptics('light');
    if (user || isGuest) {
      await continueOnce();
      return;
    }
    await continueAsGuest();
  }, [continueAsGuest, continueOnce, isGuest, user]);

  const handleEmailContinue = useCallback(async () => {
    const trimmed = email.trim();
    if (!trimmed) return;
    if (!trimmed.includes('@') || !trimmed.includes('.')) {
      setValidationError('Enter a valid email address.');
      return;
    }
    safeHaptics('light');
    setValidationError(null);
    setIsCheckingEmail(true);
    clearError();
    try {
      const mode = await checkUserExists(trimmed);
      setEmailMode(mode);
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => {
        if (mode === 'signup') nameRef.current?.focus();
        else passwordRef.current?.focus();
      }, 100);
    } catch (cause) {
      setValidationError(describeOnboardingError(cause, 'Could not check your email. Try again.'));
    } finally {
      setIsCheckingEmail(false);
    }
  }, [clearError, email]);

  const handleEmailSubmit = useCallback(async () => {
    if (!password || isLoading) return;
    safeHaptics('medium');
    setValidationError(null);
    if (emailMode === 'signin') {
      await signIn(email.trim(), password);
    } else if (emailMode === 'signup') {
      await signUp(email.trim(), password, name.trim() || undefined);
    }
  }, [email, emailMode, isLoading, name, password, signIn, signUp]);

  if (advanceError) {
    return (
      <OnboardingShell
        progress={progress}
        title="Almost there"
        subtitle={advanceError}
        ctaLabel="Retry"
        onCta={continueOnce}
      >
        <View className="flex-1" />
      </OnboardingShell>
    );
  }

  // Keep the background quiet while auto-advancing for already-signed-in users to prevent a flash.
  if (shouldAutoAdvance) {
    return <View className="flex-1 bg-systemBackground" />;
  }

  const appleFg = isDark ? '#000000' : '#FFFFFF';
  const shownError = validationError ?? authError;

  const legalFooter = (
    <Text className="mt-3 text-center text-[12px] leading-[17px] text-tertiaryLabel">
      By continuing, you agree to our{' '}
      <Text
        accessibilityRole="link"
        onPress={() => void Linking.openURL(TERMS_URL)}
        className="text-primary underline"
      >
        Terms of Service
      </Text>{' '}
      and{' '}
      <Text
        accessibilityRole="link"
        onPress={() => void Linking.openURL(PRIVACY_URL)}
        className="text-primary underline"
      >
        Privacy Policy
      </Text>
      .
    </Text>
  );

  return (
    <OnboardingShell
      progress={progress}
      onBack={
        emailMode
          ? () => {
              setEmailMode(null);
              setPassword('');
              setName('');
              setValidationError(null);
              clearError();
            }
          : goBack
      }
      onSkip={handleSkip}
      title={
        emailMode === 'signin'
          ? 'Welcome back.'
          : emailMode === 'signup'
            ? 'Create your account.'
            : 'Save your setup & sync.'
      }
      titleAccent={emailMode ? undefined : 'sync'}
      subtitle={
        emailMode
          ? email.trim()
          : 'Keep your dictionary, notes, and voice assistant synced across your devices.'
      }
      footerNote={legalFooter}
    >
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerClassName="flex-grow justify-center gap-3 pb-4"
        >
          {!emailMode ? (
            <>
              {isAppleAvailable ? (
                <Pressable
                  onPress={() => {
                    if (isLoading) return;
                    safeHaptics('light');
                    void signInWithApple();
                  }}
                  disabled={isLoading}
                  accessibilityRole="button"
                  accessibilityLabel="Continue with Apple"
                  className="h-[52px] flex-row items-center justify-center gap-2.5 rounded-full bg-label active:opacity-80"
                  style={isLoading ? { opacity: 0.5 } : undefined}
                >
                  {loadingProvider === 'apple' ? (
                    <ActivityIndicator size="small" color={appleFg} />
                  ) : (
                    <>
                      <SystemIcon name="apple.logo" mdName="Apple" size={18} color={appleFg} />
                      <Text className="text-[16px] font-semibold" style={{ color: appleFg }}>
                        Continue with Apple
                      </Text>
                    </>
                  )}
                </Pressable>
              ) : null}

              <Pressable
                onPress={() => {
                  if (isLoading) return;
                  safeHaptics('light');
                  void signInWithGoogle();
                }}
                disabled={isLoading}
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
                className="h-[52px] flex-row items-center justify-center gap-2.5 rounded-full border border-separator bg-secondarySystemGroupedBackground active:opacity-80"
                style={isLoading ? { opacity: 0.5 } : undefined}
              >
                {loadingProvider === 'google' ? (
                  <ActivityIndicator size="small" color={iosColor('label')} />
                ) : (
                  <>
                    <GoogleMark size={18} />
                    <Text className="text-[16px] font-semibold text-label">
                      Continue with Google
                    </Text>
                  </>
                )}
              </Pressable>

              <Pressable
                onPress={() => {
                  if (isLoading) return;
                  safeHaptics('light');
                  void signInWithMicrosoft();
                }}
                disabled={isLoading}
                accessibilityRole="button"
                accessibilityLabel="Continue with Microsoft"
                className="h-[52px] flex-row items-center justify-center gap-2.5 rounded-full border border-separator bg-secondarySystemGroupedBackground active:opacity-80"
                style={isLoading ? { opacity: 0.5 } : undefined}
              >
                {loadingProvider === 'microsoft' ? (
                  <ActivityIndicator size="small" color={iosColor('label')} />
                ) : (
                  <>
                    <MicrosoftMark size={18} />
                    <Text className="text-[16px] font-semibold text-label">
                      Continue with Microsoft
                    </Text>
                  </>
                )}
              </Pressable>

              <View className="flex-row items-center gap-3 py-1">
                <View className="h-px flex-1 bg-separator" />
                <Text className="text-[11px] font-semibold uppercase tracking-wider text-tertiaryLabel">
                  or
                </Text>
                <View className="h-px flex-1 bg-separator" />
              </View>

              <View className="flex-row gap-2">
                <TextInput
                  value={email}
                  onChangeText={(text) => {
                    setEmail(text);
                    if (validationError) setValidationError(null);
                    if (authError) clearError();
                  }}
                  placeholder="Email address"
                  placeholderTextColor={iosColor('tertiaryLabel')}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  returnKeyType="next"
                  onSubmitEditing={() => void handleEmailContinue()}
                  accessibilityLabel="Email address"
                  className="h-12 flex-1 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 text-[15px] text-label"
                  style={{ fontFamily: AppFont.regular }}
                />
                <Pressable
                  onPress={() => void handleEmailContinue()}
                  disabled={!email.trim() || isCheckingEmail}
                  accessibilityRole="button"
                  accessibilityLabel="Continue with email"
                  className="h-12 items-center justify-center rounded-xl bg-primary/10 px-4 active:opacity-75"
                  style={!email.trim() || isCheckingEmail ? { opacity: 0.45 } : undefined}
                >
                  {isCheckingEmail ? (
                    <ActivityIndicator size="small" color={BRAND} />
                  ) : (
                    <Text className="text-[15px] font-semibold text-primary">Next</Text>
                  )}
                </Pressable>
              </View>
            </>
          ) : (
            <>
              {emailMode === 'signup' ? (
                <TextInput
                  ref={nameRef}
                  value={name}
                  onChangeText={setName}
                  placeholder="Full name (optional)"
                  placeholderTextColor={iosColor('tertiaryLabel')}
                  autoCapitalize="words"
                  autoCorrect={false}
                  autoComplete="name"
                  returnKeyType="next"
                  onSubmitEditing={() => passwordRef.current?.focus()}
                  accessibilityLabel="Full name"
                  className="h-12 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 text-[15px] text-label"
                  style={{ fontFamily: AppFont.regular }}
                />
              ) : null}
              <TextInput
                ref={passwordRef}
                value={password}
                onChangeText={(text) => {
                  setPassword(text);
                  if (authError) clearError();
                }}
                placeholder={emailMode === 'signup' ? 'Create password (8+ chars)' : 'Password'}
                placeholderTextColor={iosColor('tertiaryLabel')}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete={emailMode === 'signup' ? 'new-password' : 'current-password'}
                returnKeyType="done"
                onSubmitEditing={() => void handleEmailSubmit()}
                accessibilityLabel="Password"
                className="h-12 rounded-xl border border-separator bg-secondarySystemGroupedBackground px-4 text-[15px] text-label"
                style={{ fontFamily: AppFont.regular }}
              />
              <Button
                onPress={() => void handleEmailSubmit()}
                disabled={!password || isLoading}
                loading={isLoading}
                size="lg"
              >
                {emailMode === 'signin' ? 'Sign In' : 'Create Account'}
              </Button>
              <Pressable
                onPress={() => {
                  setEmailMode((prev) => (prev === 'signin' ? 'signup' : 'signin'));
                  setPassword('');
                  setValidationError(null);
                  clearError();
                }}
                accessibilityRole="button"
                className="items-center py-2"
              >
                <Text className="text-[14px] font-medium text-secondaryLabel">
                  {emailMode === 'signin'
                    ? "Don't have an account? Sign up"
                    : 'Already have an account? Sign in'}
                </Text>
              </Pressable>
            </>
          )}

          {shownError ? (
            <Text accessibilityRole="alert" className="text-[14px] text-systemRed">
              {shownError}
            </Text>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </OnboardingShell>
  );
}
