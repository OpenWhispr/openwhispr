import { PermissionsAndroid } from 'react-native';

export type MicAccess = 'granted' | 'denied' | 'blocked';

// Android's own dialog ("While using the app / Only this time / Don't allow").
export async function requestMicrophone(): Promise<MicAccess> {
  const permission = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
  if (await PermissionsAndroid.check(permission)) return 'granted';
  const result = await PermissionsAndroid.request(permission);
  if (result === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
  return result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ? 'blocked' : 'denied';
}
