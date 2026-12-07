import { useCallback } from 'react';
import { Alert, Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { useAuthStore } from '@/store/useAuthStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';
import { getErrorMessage, safeHaptics } from '@/lib/utils';
import {
  GOOGLE_AUTH_DISCOVERY,
  getGoogleCalendarClientId,
} from '@/services/calendar/googleCalendarConfig';
import { buildGoogleCalendarAuthRequest } from '@/services/calendar/googleCalendarAuth';
import { captureGoogleCalendarException } from '@/services/calendar/googleCalendarTelemetry';

WebBrowser.maybeCompleteAuthSession();

/**
 * Google Calendar's sign-in, shared by Settings → Google Calendar and the Notes connect sheet so
 * both run the same flow. `connect` resolves true once an account is connected; anything that
 * stops it (a cancel, a refusal, a failure) has already been explained to the user.
 */
export function useGoogleCalendarConnect(): {
  connect: () => Promise<boolean>;
  isConnecting: boolean;
} {
  const user = useAuthStore((state) => state.user);
  const revision = useGoogleCalendarStore((state) => state.accountRevision);
  const isConnecting = useGoogleCalendarStore(
    (state) => state.isConnecting || state.isAuthSessionActive,
  );
  const connectAccount = useGoogleCalendarStore((state) => state.connect);
  const setAuthSessionActive = useGoogleCalendarStore((state) => state.setAuthSessionActive);

  const connect = useCallback(async (): Promise<boolean> => {
    const ownerId = calendarOwnerUserId(user);
    const current = (): boolean =>
      calendarOwnerUserId(useAuthStore.getState().user) === ownerId &&
      useGoogleCalendarStore.getState().accountRevision === revision;
    if (!current() || useGoogleCalendarStore.getState().isAuthSessionActive) return false;
    if (!ownerId) {
      Alert.alert('Sign in required', 'Sign in to connect Google Calendar.');
      return false;
    }
    if (Platform.OS !== 'ios') {
      Alert.alert('Not available', 'Google Calendar integration is available on iOS.');
      return false;
    }

    const clientId = getGoogleCalendarClientId();
    if (!clientId) {
      Alert.alert(
        'Google Calendar unavailable',
        'Google Calendar OAuth is not configured for this build.',
      );
      return false;
    }

    const request = buildGoogleCalendarAuthRequest(clientId);
    try {
      setAuthSessionActive(true);
      const result = await request.promptAsync(GOOGLE_AUTH_DISCOVERY);
      if (!current()) return false;
      if (result.type === 'cancel' || result.type === 'dismiss') return false;
      if (result.type === 'locked') {
        Alert.alert('Google Calendar', 'Another sign-in flow is already in progress.');
        return false;
      }
      if (result.type === 'error') {
        captureGoogleCalendarException(
          result.error ?? new Error('Google Calendar authorization failed'),
          'oauth_prompt',
        );
        Alert.alert(
          'Google Calendar',
          result.error?.message || 'Google Calendar authorization failed.',
        );
        return false;
      }
      if (result.type !== 'success') {
        Alert.alert('Google Calendar', 'Google Calendar authorization did not complete.');
        return false;
      }
      const code = result.params.code;
      if (!code || !request.codeVerifier) {
        Alert.alert('Google Calendar', 'Google did not return an authorization code.');
        return false;
      }

      await connectAccount({
        clientId,
        code,
        codeVerifier: request.codeVerifier,
        redirectUri: request.redirectUri,
      });
      if (!current()) return false;
      safeHaptics('success');
      return true;
    } catch (connectError) {
      if (!current()) return false;
      captureGoogleCalendarException(connectError, 'oauth_connect_ui');
      Alert.alert(
        'Google Calendar',
        getErrorMessage(connectError, 'Unable to connect Google Calendar.'),
      );
      return false;
    } finally {
      if (current()) setAuthSessionActive(false);
    }
  }, [connectAccount, revision, setAuthSessionActive, user]);

  return { connect, isConnecting };
}
