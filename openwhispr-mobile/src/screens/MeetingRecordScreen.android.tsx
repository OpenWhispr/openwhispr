import React, { useEffect } from 'react';
import { CloudMeetingScreen } from '@/android/CloudMeetingScreen';
import { MeetingRecordScreen as LocalMeetingScreen } from '@/android/MeetingRecordScreen';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { meetingRecordsLive, meetingRoute } from '@/android/meetingRouting';
import { useActiveMeetingStore } from '@/android/activeMeetingStore';
import { dlog } from '@/android/lib/debugLog';

export function MeetingRecordScreen(): React.JSX.Element {
  // Subscribed so a change re-renders; meetingRoute reads the same stores.
  const user = useAuthStore((state) => state.user);
  useProcessingModeStore((state) => state.activeMode);
  useConfigStore((state) => state.config?.inference?.meeting);
  const activeCloud = useActiveMeetingStore((state) => state.capture != null);
  const route = meetingRoute();
  const live = activeCloud || meetingRecordsLive(route);
  const signedIn = !!user && !user.isAnonymous;
  useEffect(() => {
    dlog.info('meet', 'route', { mode: live ? 'live' : 'local', why: route, signed_in: signedIn });
  }, [live, route, signedIn]);
  return live ? <CloudMeetingScreen /> : <LocalMeetingScreen />;
}
