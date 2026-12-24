import { AppGroupStorage } from '../../modules/app-group-storage/src';

// PrimaryLanguage declared by the keyboard extension's Info.plist. Used only as
// an OTA fallback on older native builds that predate `isKeyboardExtensionEnabled`.
export const OPENWHISPR_KEYBOARD_TAG = 'mul';

// Reports whether the user has ADDED this build's OpenWhispr keyboard in iOS
// Settings. Prefers exact bundle-ID lookup in AppleKeyboards so other
// multilingual ("mul") keyboards (or another OpenWhispr build on the same
// device) never trigger a false positive. This still says nothing about Full
// Access: AppleKeyboards lists the extension either way.
export function isKeyboardInstalled(): boolean {
  const exact = AppGroupStorage.isKeyboardExtensionEnabled?.();
  if (typeof exact === 'boolean') return exact;
  return AppGroupStorage.getActiveInputModes().includes(OPENWHISPR_KEYBOARD_TAG);
}
