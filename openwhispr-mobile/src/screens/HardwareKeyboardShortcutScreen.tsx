import React from 'react';
import { Linking } from 'react-native';
import { SettingsRow, SettingsSection } from '@/components/ui/SettingsSection';
import { SettingsScreen } from '@/components/ui/SettingsScreen';
import { Text } from '@/components/ui/Text';
import {
  DictationModeSection,
  NotificationsSection,
  TryItSection,
} from '@/components/settings/DictationShortcutSetup';

export const SHORTCUTS_CREATE_URL = 'shortcuts://create-shortcut';
export const SHORTCUTS_APP_URL = 'shortcuts://';
// Full Keyboard Access claims Tab and Fn combos by default and no Option ones.
const SUGGESTED_COMBO = '⌥D';

// iOS can refuse the editor deep link. The Shortcuts app itself is enough, since
// step 2 says which action to add, and a refusal must never become an error screen.
async function openShortcuts(): Promise<void> {
  try {
    await Linking.openURL(SHORTCUTS_CREATE_URL);
  } catch {
    await Linking.openURL(SHORTCUTS_APP_URL).catch(() => undefined);
  }
}

/**
 * Setup for dictating from a hardware keyboard (plugins/hotkey-dictation).
 * iPadOS hides third-party keyboards while a hardware keyboard is attached, so
 * the path is a Shortcuts action bound to a Full Keyboard Access command, with
 * the transcript delivered on the clipboard. Apple doesn't allow deep links into
 * Accessibility settings, so steps 3 and 4 are written out.
 */
export function HardwareKeyboardShortcutScreen() {
  return (
    <SettingsScreen>
      <Text className="px-4 pb-2 text-[15px] text-secondaryLabel">
        Press a key combination in any app to start dictating, press it again to stop, then press ⌘V
        to paste.
      </Text>
      <DictationModeSection
        title="1. Dictation mode"
        description="Keep this on so the shortcut starts recording instantly."
        testID="hardware-keyboard-dictation-mode"
      />
      <SettingsSection title="2. Add the shortcut">
        <SettingsRow
          iconStyle="line"
          icon="square.stack.3d.up"
          mdIcon="Layers"
          title="Open Shortcuts"
          description="Add the “Toggle OpenWhispr Dictation” action, then tap Done."
          onPress={openShortcuts}
        />
      </SettingsSection>
      <SettingsSection title="3. Turn on Full Keyboard Access">
        <SettingsRow
          iconStyle="line"
          icon="keyboard"
          mdIcon="Keyboard"
          title="Full Keyboard Access"
          description="In Settings → Accessibility → Keyboards & Typing, turn Full Keyboard Access on. The shortcut does nothing while it is off."
          showChevron={false}
        />
      </SettingsSection>
      <SettingsSection title="4. Assign a key combination">
        <SettingsRow
          iconStyle="line"
          icon="command"
          mdIcon="Command"
          title="Toggle OpenWhispr Dictation"
          description={`In Full Keyboard Access, open Commands, tap this action under Shortcuts, then press ${SUGGESTED_COMBO} (Option-D).`}
          showChevron={false}
        />
      </SettingsSection>
      <NotificationsSection
        title="5. Allow notifications"
        description="Shows “Copied — press ⌘V to paste” after each dictation."
      />
      <TryItSection
        placeholder={`${SUGGESTED_COMBO}, speak, ${SUGGESTED_COMBO}, then ⌘V`}
        testID="hardware-keyboard-try-it"
      />
    </SettingsScreen>
  );
}
