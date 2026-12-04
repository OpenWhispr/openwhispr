import { useEffect, useRef } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import AuthScreen, { isAuthReason } from '@/screens/AuthScreen.android';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import { needsEmailVerification } from '@/android/auth/emailVerification';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useUsageStore } from '@/android/store/useUsageStore';
import { useEndedSession } from '@/android/auth/endedSession';
import { dlog } from '@/android/lib/debugLog';

export default function AuthRoute() {
  const params = useLocalSearchParams<{
    returnTo?: string;
    superwallPlacement?: string;
    reason?: string;
    folderId?: string;
    spaceId?: string;
    eventId?: string;
  }>();
  const user = useAuthStore((state) => state.user);
  const rejected = useUsageStore((state) => state.sessionRejected);
  // An ended session found at launch keeps its account too (F4); usage may not know of it yet.
  const endedAccount = useEndedSession((state) => state.user?.id);
  const sessionRejected = rejected || (!!user && endedAccount === user.id);
  // Signed up by email and waited on Verify your email: the meeting is no longer what the user is
  // doing (verifying can take minutes), so it doesn't start by itself.
  const waitedToVerify = useRef(false);
  if (needsEmailVerification(user)) waitedToVerify.current = true;
  // The user object changes again as its plan arrives, while this screen is still leaving: one
  // trip to the recorder, or a second recorder would start a second meeting.
  const sentOn = useRef(false);

  useEffect(() => {
    // An anonymous session is here to become an account; only a real one is
    // done and gets sent on.
    // Android retains the local account while a rejected cloud session is
    // replaced. Do not dismiss its sign-in screen before that succeeds.
    // An email account that hasn't verified stays here on Verify your email (6.1 / 6.4).
    if (requiresRealAccount(user) || sessionRejected || needsEmailVerification(user)) return;
    if (params.returnTo === 'account') {
      const placement = params.superwallPlacement
        ? `?superwallPlacement=${encodeURIComponent(params.superwallPlacement)}`
        : '';
      router.replace(`/(account)${placement}`);
      return;
    }
    if (params.returnTo === 'meeting') {
      if (sentOn.current) return;
      sentOn.current = true;
      if (waitedToVerify.current) {
        router.replace('/(tabs)/(notes)');
        return;
      }
      // Signed in from Record a meeting: the meeting starts as the start sheet left it.
      const meeting: Record<string, string> = { autostart: '1' };
      if (params.folderId) meeting.folderId = params.folderId;
      else if (params.spaceId) meeting.spaceId = params.spaceId;
      if (params.eventId) meeting.eventId = params.eventId;
      dlog.info('auth', 'return', { to: 'meeting', autostart: true });
      // Anchored, so Notes sits under the recorder and Back reaches its Stop and save.
      router.replace(
        { pathname: '/(tabs)/(notes)/meeting-record', params: meeting },
        { withAnchor: true },
      );
      return;
    }
    router.replace('/(tabs)/(record)');
  }, [
    params.returnTo,
    params.superwallPlacement,
    params.folderId,
    params.spaceId,
    params.eventId,
    user,
    sessionRejected,
  ]);

  return (
    <AuthScreen
      reason={isAuthReason(params.reason) ? params.reason : undefined}
      // The server refused this account's session: sign it in again (2.5), keeping its notes.
      signInAgainEmail={sessionRejected && user && !user.isAnonymous ? user.email : undefined}
      // In the app someone is already using OpenWhispr without an account, so there is no guest
      // link (1.2); for an anonymous session it would also clear the session, notes and all.
      hideGuestContinue
      onClose={() => {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace('/(tabs)/(record)');
        }
      }}
    />
  );
}
