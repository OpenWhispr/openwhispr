import React, { useEffect } from 'react';
import { CloudMeetingScreen } from '@/android/CloudMeetingScreen';
import { MeetingRecordScreen as LocalMeetingScreen } from '@/android/MeetingRecordScreen';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { canRunCloudMeeting } from '@/android/lib/accountAccess';
import { dlog } from '@/android/lib/debugLog';

export function MeetingRecordScreen(): React.JSX.Element {
  const user = useAuthStore((state) => state.user);
  const mode = useProcessingModeStore((state) => state.activeMode);
  // Processing → Meeting recording → On device keeps the meeting on the phone even for an
  // account that can use Cloud. The local screen still sends it live when a key is saved for
  // meetings, since that choice replaces On device in Processing.
  const onDevice = useConfigStore((state) => state.config?.inference?.meeting?.mode === 'local');
  const cloud = !onDevice && canRunCloudMeeting(user, mode);
  const signedIn = !!user && !user.isAnonymous;
  useEffect(() => {
    dlog.info('meet', 'route', {
      mode: cloud ? 'cloud' : 'local',
      why: cloud
        ? 'cloud_allowed'
        : onDevice
          ? 'on_device'
          : mode === 'private'
            ? 'private_mode'
            : 'no_account',
      signed_in: signedIn,
    });
  }, [cloud, mode, onDevice, signedIn]);
  return cloud ? <CloudMeetingScreen /> : <LocalMeetingScreen />;
}
