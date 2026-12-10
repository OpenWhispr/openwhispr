import { Platform } from 'react-native';
import {
  keyboardDirectDictationEnabled,
  keyboardDirectDictationSupported,
  keyboardDirectPauseAudioEnabled,
  keyboardDirectPauseAudioSupported,
} from '@/lib/keyboardDirectSetting';
import type { UserConfig } from '@/types';

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    supportsKeyboardDirectDictation: true,
    supportsKeyboardDirectPauseAudio: true,
  },
}));

import { AppGroupStorage } from '../../../modules/app-group-storage/src';

const originalOS = Platform.OS;
const originalVersion = Object.getOwnPropertyDescriptor(Platform, 'Version');
function setIOSVersion(version: string): void {
  Object.defineProperty(Platform, 'Version', { configurable: true, value: version });
}

const config = (keyboardDirectDictation?: boolean): UserConfig => ({
  defaultMode: 'cloud',
  keyboardDirectDictation,
});

beforeEach(() => {
  Platform.OS = 'ios';
  setIOSVersion('26.1');
});

afterEach(() => {
  Platform.OS = originalOS;
  AppGroupStorage.supportsKeyboardDirectDictation = true;
  AppGroupStorage.supportsKeyboardDirectPauseAudio = true;
  if (originalVersion) Object.defineProperty(Platform, 'Version', originalVersion);
});

describe('keyboardDirectDictationEnabled', () => {
  it('is on for a config that never saved the setting, and before config loads', () => {
    expect(keyboardDirectDictationEnabled(config())).toBe(true);
    expect(keyboardDirectDictationEnabled(null)).toBe(true);
  });

  it('follows a saved choice', () => {
    expect(keyboardDirectDictationEnabled(config(true))).toBe(true);
    expect(keyboardDirectDictationEnabled(config(false))).toBe(false);
  });

  it.each([
    ['iOS 18', () => setIOSVersion('18.7')],
    ['an older native build', () => (AppGroupStorage.supportsKeyboardDirectDictation = false)],
    ['Android', () => (Platform.OS = 'android')],
  ])('is off on %s, even when turned on', (_label, arrange) => {
    arrange();
    expect(keyboardDirectDictationSupported()).toBe(false);
    expect(keyboardDirectDictationEnabled(config(true))).toBe(false);
  });
});

describe('keyboardDirectPauseAudioEnabled', () => {
  it('is on until the user turns it off', () => {
    expect(keyboardDirectPauseAudioSupported()).toBe(true);
    expect(keyboardDirectPauseAudioEnabled(null)).toBe(true);
    expect(keyboardDirectPauseAudioEnabled(config())).toBe(true);
    expect(keyboardDirectPauseAudioEnabled({ ...config(), keyboardDirectPauseAudio: false })).toBe(
      false,
    );
  });

  it('is off while dictating in the keyboard is off', () => {
    expect(
      keyboardDirectPauseAudioEnabled({ ...config(false), keyboardDirectPauseAudio: true }),
    ).toBe(false);
  });

  it.each([
    ['iOS 18', () => setIOSVersion('18.7')],
    ['Android', () => (Platform.OS = 'android')],
    [
      'a build predating pause audio',
      () => (AppGroupStorage.supportsKeyboardDirectPauseAudio = false),
    ],
    [
      'a build predating direct dictation',
      () => (AppGroupStorage.supportsKeyboardDirectDictation = false),
    ],
  ])('is unsupported and off on %s, even when turned on', (_label, arrange) => {
    arrange();
    expect(keyboardDirectPauseAudioSupported()).toBe(false);
    expect(
      keyboardDirectPauseAudioEnabled({ ...config(true), keyboardDirectPauseAudio: true }),
    ).toBe(false);
  });
});
