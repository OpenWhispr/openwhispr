import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Linking, View } from 'react-native';
import {
  SettingsRow,
  SettingsSection,
  SettingsTextFieldRow,
} from '@/components/ui/SettingsSection';
import { SettingsSwitch } from '@/components/ui/SettingsSwitch';
import { SystemIcon } from '@/components/ui/SystemIcon';
import {
  getNotificationStatus,
  requestNotifications,
  type NotificationStatus,
} from '@/lib/notifications';
import { LiveActivity } from '../../../modules/live-activity/src';

/**
 * Steps shared by the setup screens for the dictation actions in
 * plugins/hotkey-dictation (the hardware-keyboard shortcut and Quick Dictation):
 * both record through the warm mic, report the result in a banner, and leave the
 * transcript on the clipboard.
 */

export function DictationModeSection({
  title,
  description,
  testID,
}: {
  title: string;
  description: string;
  testID: string;
}) {
  const [dictationMode, setDictationMode] = useState(() => LiveActivity.isDictationModeEnabled());
  return (
    <SettingsSection title={title}>
      <SettingsRow
        iconStyle="line"
        icon="waveform"
        mdIcon="Activity"
        title="Dictation mode"
        description={description}
        rightElement={
          <SettingsSwitch
            testID={testID}
            value={dictationMode}
            onValueChange={(next) => {
              LiveActivity.setDictationMode(next);
              setDictationMode(next);
            }}
          />
        }
        showChevron={false}
      />
    </SettingsSection>
  );
}

/**
 * Asks for notification permission, or sends a denied user to Settings. Renders
 * nothing once notifications are allowed, or while the status is still loading.
 * Re-reads on return from Settings, where a denied user may have allowed them.
 */
export function NotificationsSection({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  const [status, setStatus] = useState<NotificationStatus | null>(null);

  const refresh = useCallback(() => {
    getNotificationStatus()
      .then(setStatus)
      .catch(() => setStatus('unavailable'));
  }, []);

  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  const handlePress = useCallback(async () => {
    if (status === 'denied') {
      await Linking.openSettings();
      return;
    }
    setStatus(await requestNotifications());
  }, [status]);

  if (status !== 'undetermined' && status !== 'denied') return null;

  return (
    <SettingsSection title={title}>
      <SettingsRow
        iconStyle="line"
        icon="bell.badge"
        mdIcon="BellRing"
        title={status === 'denied' ? 'Open Settings' : 'Allow notifications'}
        description={description}
        onPress={handlePress}
      />
    </SettingsSection>
  );
}

/** A field to paste the first transcript into, checked off once it holds text. */
export function TryItSection({ placeholder, testID }: { placeholder: string; testID: string }) {
  const [text, setText] = useState('');
  const tried = text.trim().length > 0;
  return (
    <SettingsSection title="Try it">
      <SettingsTextFieldRow
        icon="text.cursor"
        mdIcon="TextCursorInput"
        placeholder={placeholder}
        value={text}
        onChangeText={setText}
        testID={testID}
        trailing={
          tried ? (
            <View testID={`${testID}-done`}>
              <SystemIcon
                name="checkmark.circle.fill"
                mdName="CircleCheck"
                size={20}
                color="systemGreen"
              />
            </View>
          ) : null
        }
      />
    </SettingsSection>
  );
}
