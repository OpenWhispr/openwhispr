import React from 'react';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { Text } from '@/components/ui/Text';
import {
  DictationModeSection,
  NotificationsSection,
  TryItSection,
} from '@/components/settings/DictationShortcutSetup';

/**
 * Setup for Quick Dictation on the Action Button (plugins/hotkey-dictation,
 * QuickDictationIntent): a press and hold starts dictating in any app with the
 * keyboard closed, the next one stops and copies the transcript. Apple offers no
 * public link to Settings → Action Button, so step 2 is written out.
 */
export function ActionButtonScreen() {
  return (
    <SettingsScreen>
      <Text className="px-4 pb-2 text-[15px] text-secondaryLabel">
        Press and hold the Action Button in any app to start dictating, press and hold it again to
        stop, then paste the transcript wherever you want it.
      </Text>
      <DictationModeSection
        title="1. Dictation mode"
        description="Keep this on so the Action Button starts recording instantly."
        testID="action-button-dictation-mode"
      />
      <SettingsSection title="2. Assign the Action Button">
        <SettingsRow
          iconStyle="line"
          icon="button.programmable"
          mdIcon="Smartphone"
          title="Quick Dictation"
          description="In Settings → Action Button, swipe to Shortcut, tap the shortcut below it, then choose Quick Dictation under OpenWhispr."
          showChevron={false}
        />
      </SettingsSection>
      <NotificationsSection
        title="3. Allow notifications"
        description="Shows “Copied” after each dictation, so you know when to paste."
      />
      <TryItSection
        placeholder="Hold the Action Button, speak, hold it again, then paste here"
        testID="action-button-try-it"
      />
      <Text className="px-8 pb-4 text-[13px] text-secondaryLabel">
        You can also say “OpenWhispr quick dictation” to Siri.
      </Text>
    </SettingsScreen>
  );
}
