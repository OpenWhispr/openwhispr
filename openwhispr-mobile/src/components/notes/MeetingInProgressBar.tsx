import { useRef } from 'react';
import type React from 'react';
import { View } from 'react-native';
import { router, useSegments } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RecordingCapsule } from '@/components/ui/RecordingCapsule';
import { TAB_BAR_CLEARANCE, isTabBarHidden } from '@/components/ui/tabBarClearance';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { confirmEndMeeting } from '@/lib/alerts';
import { meetingBarState } from '@/lib/notes/meetingCapture';
import { Sentry } from '@/lib/sentry';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { isMeetingBarShown } from './meetingBarLayout';
import { useMeetingSession } from './MeetingSessionProvider';

const MEETING_ROUTE = '/(tabs)/(notes)/meeting-record';

/** Distance from the screen bottom: above the keyboard when it is open, else clear of the tab bar or home indicator. */
export function meetingBarBottom(input: {
  tabBarVisible: boolean;
  insetBottom: number;
  keyboardHeight: number;
}): number {
  if (input.keyboardHeight > 0) return input.keyboardHeight + 12;
  return input.tabBarVisible ? TAB_BAR_CLEARANCE + 4 : input.insetBottom + 12;
}

/**
 * A capsule floating over every screen while a meeting is open, so the user can tell it is
 * recording, tap back into it, or end it. Hidden on the meeting screen itself, during the
 * keyboard handoff takeover, and when nobody is signed in.
 */
export function MeetingInProgressBar(): React.JSX.Element | null {
  const session = useMeetingSession();
  const segments = useSegments() as string[];
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const handoffActive = useHandoffStore((s) => s.isActive);
  const signedIn = useAuthStore((s) => s.user != null || s.isGuest);
  // A second tap while the stop is in flight would ask to end an already ending meeting.
  const stoppingRef = useRef(false);

  const onMeetingScreen = segments[1] === '(notes)' && segments[2] === 'meeting-record';
  if (
    !isMeetingBarShown({
      meetingOpen: session.phase !== 'idle',
      signedIn,
      handoffActive,
      onMeetingScreen,
    })
  ) {
    return null;
  }

  const state = meetingBarState({
    phase: session.phase,
    path: session.path,
    capturing: session.capturing,
    cloudStatus: session.cloud.status,
    captureStarted: session.cloud.liveSinceMs !== null,
  });

  const tabBarShown = segments[0] === '(tabs)' && !isTabBarHidden(segments, handoffActive);
  const bottom = meetingBarBottom({
    tabBarVisible: tabBarShown,
    insetBottom: insets.bottom,
    keyboardHeight,
  });

  const openMeeting = (): void => {
    safeHaptics('light');
    router.navigate(MEETING_ROUTE);
  };

  const runStop = (): void => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    session
      .stop()
      .catch((error: unknown): void => {
        Sentry.captureException(error);
      })
      .finally(() => {
        stoppingRef.current = false;
      });
  };

  const confirmStop = (): void => {
    if (stoppingRef.current) return;
    // Capture has already permanently stopped on a cloud error; don't ask "Keep recording".
    if (session.path === 'cloud' && session.cloud.status === 'error') {
      runStop();
      return;
    }
    confirmEndMeeting(runStop);
  };

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        left: insets.left,
        right: insets.right,
        bottom,
        alignItems: 'center',
        zIndex: 9000,
      }}
    >
      <RecordingCapsule
        label={state.label}
        recordingAudio={state.recordingAudio}
        seconds={state.showClock ? session.capturedSeconds : null}
        onPress={openMeeting}
        accessibilityLabel={`Meeting in progress, ${state.label.toLowerCase()}. Open the meeting`}
        onStop={state.showStop ? confirmStop : undefined}
        stopAccessibilityLabel="End meeting"
        dotTestID="meeting-bar-dot"
      />
    </View>
  );
}
