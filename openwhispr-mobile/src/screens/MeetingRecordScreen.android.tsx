import React, { useEffect } from 'react';
import { CloudMeetingScreen } from '@/android/CloudMeetingScreen';
import { MeetingRecordScreen as LocalMeetingScreen } from '@/android/MeetingRecordScreen';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { canRunCloudMeeting } from '@/android/lib/accountAccess';
import { dlog } from '@/android/lib/debugLog';

/** Whether a key is saved for meetings; loaded here so the route needn't import the providers. */
function hasMeetingKey(): boolean {
  const { meetingKey } =
    require('@/android/providers/liveMeeting') as typeof import('@/android/providers/liveMeeting');
  return !!meetingKey();
}

export function MeetingRecordScreen(): React.JSX.Element {
  const user = useAuthStore((state) => state.user);
  const mode = useProcessingModeStore((state) => state.activeMode);
  // Processing → Meeting recording decides where the meeting runs. On device keeps it on the
  // phone even for an account that can use Cloud; a key saved for meetings records live through
  // that key with or without an account; OpenWhispr Cloud needs an account that can use it.
  const meeting = useConfigStore((state) => state.config?.inference?.meeting);
  const onDevice = meeting?.mode === 'local';
  const ownKey = !onDevice && meeting?.mode === 'providers' && hasMeetingKey();
  const cloud = !onDevice && (ownKey || canRunCloudMeeting(user, mode));
  const signedIn = !!user && !user.isAnonymous;
  useEffect(() => {
    dlog.info('meet', 'route', {
      mode: cloud ? 'cloud' : 'local',
      why: ownKey
        ? 'own_key'
        : cloud
          ? 'cloud_allowed'
          : onDevice
            ? 'on_device'
            : mode === 'private'
              ? 'private_mode'
              : 'no_account',
      signed_in: signedIn,
    });
  }, [cloud, mode, onDevice, ownKey, signedIn]);
  return cloud ? <CloudMeetingScreen /> : <LocalMeetingScreen />;
}
