import { Platform } from 'react-native';
import { AppGroupStorage } from '../../modules/app-group-storage/src';

/**
 * Whether a hardware model has an Action Button, which can run Quick Dictation
 * (plugins/hotkey-dictation). The first were the iPhone 15 Pro and Pro Max
 * (iPhone16,1 and 16,2; the plain iPhone 15 is iPhone15,4 and 15,5), and every
 * iPhone since has one, the 16e (iPhone17,5) included. Any other identifier, an
 * iPad or iPod, or an unreadable one counts as none.
 */
export function modelHasActionButton(modelIdentifier: string | null): boolean {
  const match = /^iPhone(\d+),\d+$/.exec(modelIdentifier ?? '');
  return match !== null && Number(match[1]) >= 16;
}

export function deviceHasActionButton(): boolean {
  if (Platform.OS !== 'ios') return false;
  return modelHasActionButton(AppGroupStorage.getDeviceModelIdentifier());
}
