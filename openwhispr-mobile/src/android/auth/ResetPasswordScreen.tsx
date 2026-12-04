import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { resetPasswordWithToken } from '@/android/lib/authClient';
import { useAuthStore } from '@/android/store/useAuthStore';
import { safeHaptics } from '@/android/shared/lib/utils';
import { showToast } from '../settings/kit';
import { ForgotPassword } from './ForgotPassword';
import {
  AuthBackground,
  AuthField,
  AuthHeader,
  AuthLine,
  AuthTitle,
  FieldNote,
  WhiteButton,
  authLayout,
} from './look';
import {
  MIN_PASSWORD_LENGTH,
  forgetResetEmail,
  pendingResetEmail,
  readResetOutcome,
  rememberResetDone,
  resetDoneFor,
  signedInAs,
  type ResetDone,
} from './passwordReset';
import { rememberSignInMethod } from './authErrors';
import { useAuthT } from './strings';

type Stage = 'form' | 'expired' | 'done';

/**
 * Opened by the link in the reset email (3.7–3.11), so there is no Back: the way out is Save,
 * or Back to sign in on an expired link. On success the app signs in with the new password
 * when this phone asked for the link; otherwise it says to sign in.
 */
export function ResetPasswordScreen({
  token,
  invalid,
  onSignIn,
  onContinue,
}: {
  token?: string;
  /** The API redirected with ?error=INVALID_TOKEN: old, used or mistyped. */
  invalid: boolean;
  onSignIn: () => void;
  onContinue: () => void;
}) {
  const t = useAuthT();
  const insets = useSafeAreaInsets();
  const signIn = useAuthStore((state) => state.signIn);
  const user = useAuthStore((state) => state.user);
  const [email] = useState(() => pendingResetEmail());
  // When the new password signs in to another account, Root rebuilds the navigator and reopens
  // this screen for the same link: the copy that saved is gone, so the outcome lives outside it
  // (passwordReset.ts). Read once, so a screen left open past the link's hour doesn't change.
  const [done, setDone] = useState<ResetDone | null>(() => resetDoneFor(token));
  const [stage, setStage] = useState<Stage>(() =>
    done ? 'done' : invalid || !token ? 'expired' : 'form',
  );
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [tooShort, setTooShort] = useState(false);
  const [saving, setSaving] = useState(false);
  // Only while this phone is still signed in as the reset account: the same link opened again
  // after a sign-out or a switch to another account says to sign in.
  const signedIn = done?.signedIn !== false && signedInAs(user, done?.email);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const save = useCallback(async () => {
    if (!token || saving) return;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setTooShort(true);
      return;
    }
    safeHaptics('medium');
    setSaving(true);
    let outcome;
    try {
      outcome = readResetOutcome(await resetPasswordWithToken(password, token));
    } catch {
      outcome = { kind: 'network' as const };
    }
    let result: ResetDone = { signedIn: false, email };
    if (outcome.kind === 'saved') {
      // Before the sign-in, which unmounts this screen when it changes the account: the link
      // is spent either way.
      forgetResetEmail();
      rememberResetDone(token, { signedIn: email ? null : false, email });
    }
    if (outcome.kind === 'saved' && email) {
      // No second sign-in: the new password signs this phone in.
      try {
        await signIn(email, password);
      } catch {
        useAuthStore.setState({ isLoading: false });
      }
      const ok = signedInAs(useAuthStore.getState().user, email);
      if (ok) rememberSignInMethod(email, 'email');
      // The sign-in's own error has nowhere to show here; the success screen says what to do.
      useAuthStore.getState().clearError();
      result = { signedIn: ok, email };
      rememberResetDone(token, result);
    }
    if (!mounted.current) return;
    setSaving(false);
    if (outcome.kind === 'saved') {
      setDone(result);
      setStage('done');
    } else if (outcome.kind === 'invalidToken') setStage('expired');
    else if (outcome.kind === 'tooShort') setTooShort(true);
    else
      showToast(
        t(
          outcome.kind === 'rateLimited'
            ? 'tooManyTries'
            : outcome.kind === 'network'
              ? 'networkError'
              : 'signInFailed',
        ),
        'neutral',
      );
  }, [email, password, saving, signIn, t, token]);

  const met = password.length >= MIN_PASSWORD_LENGTH;
  return (
    <AuthBackground>
      <StatusBar style="light" />
      {/* Edge-to-edge Android doesn't resize the window for the keyboard. */}
      <KeyboardAvoidingView style={{ flex: 1, paddingTop: insets.top }} behavior="height">
        <View style={{ paddingHorizontal: 16, marginBottom: 20 }}>
          <AuthHeader label={t('back')} />
        </View>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            flexGrow: 1,
            paddingBottom: Math.max(insets.bottom, 8),
          }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          {stage === 'expired' ? (
            <ForgotPassword
              initialEmail={email ?? ''}
              title={t('linkExpiredTitle')}
              body={t('linkExpiredBody')}
              sendLabel={t('sendNewLink')}
              onBackToSignIn={onSignIn}
            />
          ) : stage === 'done' ? (
            <View style={authLayout.content}>
              <View style={authLayout.stack}>
                <AuthTitle>{t('passwordUpdatedTitle')}</AuthTitle>
                <AuthLine text={t(signedIn ? 'passwordUpdatedBody' : 'passwordUpdatedSignIn')} />
              </View>
              <WhiteButton
                label={signedIn ? t('continue') : t('signIn')}
                onPress={signedIn ? onContinue : onSignIn}
              />
            </View>
          ) : (
            <View style={authLayout.content}>
              <View style={authLayout.stack}>
                <AuthTitle>{t('newPasswordTitle')}</AuthTitle>
                {email ? <AuthLine text={t('newPasswordFor', { email })} /> : null}
              </View>
              <View style={authLayout.stack}>
                <View style={authLayout.group}>
                  <AuthField
                    value={password}
                    onChangeText={(value) => {
                      setPassword(value);
                      setTooShort(false);
                    }}
                    placeholder={t('newPasswordField')}
                    accessibilityLabel={t('newPasswordField')}
                    secureTextEntry={!shown}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="new-password"
                    autoFocus
                    returnKeyType="done"
                    onSubmitEditing={() => void save()}
                    error={tooShort}
                    faded={saving}
                    reveal={{
                      shown,
                      onToggle: () => setShown((value) => !value),
                      show: t('showPassword'),
                      hide: t('hidePassword'),
                      showLabel: t('showPasswordLabel'),
                      hideLabel: t('hidePasswordLabel'),
                    }}
                  />
                  {/* The rule sits quietly under the field and ticks when met; red only after Save. */}
                  {tooShort ? (
                    <FieldNote error text={t('passwordTooShort')} />
                  ) : (
                    <View style={{ opacity: saving ? 0.5 : met ? 1 : 0.72 }}>
                      <FieldNote text={`${met ? '✓ ' : ''}${t('atLeast8')}`} />
                    </View>
                  )}
                </View>
                <WhiteButton
                  label={t('savePassword')}
                  busy={saving}
                  busyLabel={t('saving')}
                  disabled={!password}
                  onPress={() => void save()}
                />
              </View>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </AuthBackground>
  );
}
