import { Platform } from 'react-native';
import type { UserConfig } from '@/types';
import { AppGroupStorage } from '../../modules/app-group-storage/src';

/**
 * The keyboard records on its own from iOS 26, with a native build that can share the session
 * with it (an OTA update can land on an older build that can't).
 */
export function keyboardDirectDictationSupported(): boolean {
  return (
    Platform.OS === 'ios' &&
    Number.parseInt(String(Platform.Version), 10) >= 26 &&
    AppGroupStorage.supportsKeyboardDirectDictation
  );
}

/**
 * On unless the user turned it off. Off where the keyboard can't record, so no session or
 * snapshot is shared with a keyboard that would never use it.
 */
export function keyboardDirectDictationEnabled(config: UserConfig | null): boolean {
  return keyboardDirectDictationSupported() && (config?.keyboardDirectDictation ?? true);
}

/**
 * Pausing other audio from the keyboard requires a native build whose keyboard extension reads
 * `pauseOtherAudio` and sends `.notifyOthersOnDeactivation` after capture ends (an OTA update
 * can land on an older build that doesn't).
 */
export function keyboardDirectPauseAudioSupported(): boolean {
  return keyboardDirectDictationSupported() && AppGroupStorage.supportsKeyboardDirectPauseAudio;
}

/**
 * The keyboard may record while other audio plays, pausing it for the take and asking iOS to
 * resume it afterwards. Off unless the user turned it on: the app's own recording, which the
 * keyboard otherwise opens, plays along with the audio instead of pausing it.
 */
export function keyboardDirectPauseAudioEnabled(config: UserConfig | null): boolean {
  return (
    keyboardDirectPauseAudioSupported() &&
    keyboardDirectDictationEnabled(config) &&
    (config?.keyboardDirectPauseAudio ?? false)
  );
}
