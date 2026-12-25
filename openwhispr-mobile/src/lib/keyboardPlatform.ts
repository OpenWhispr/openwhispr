import { Platform } from 'react-native';

/**
 * Whether this platform has an OpenWhispr keyboard to dictate in. Only iOS does; elsewhere the
 * Dictation tab records in the app.
 */
export function hasOpenWhisprKeyboard(): boolean {
  return Platform.OS === 'ios';
}
