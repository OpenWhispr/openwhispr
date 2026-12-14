import Constants from 'expo-constants';

export interface SupportMailDeviceInfo {
  version?: string | null;
  build?: string | null;
  release?: string | null;
  manufacturer?: string | null;
  model?: string | null;
}

const clean = (value: string | null | undefined) =>
  // eslint-disable-next-line no-control-regex
  (value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/**
 * Short app-and-phone header for the Android Get help email draft, ending with two blank lines so
 * Gmail's mailto cursor lands on an empty line ready to dictate into. No email, account id, or keys.
 */
export function buildSupportMailBody(info: SupportMailDeviceInfo): string | undefined {
  const version = clean(info.version);
  const build = clean(info.build);
  const release = clean(info.release);
  const maker = clean(info.manufacturer);
  const model = clean(info.model);
  const app = version ? `OpenWhispr ${version}${build ? ` (${build})` : ''}` : '';
  const os = release ? `Android ${release}` : '';
  const phone =
    maker && model && !model.toLowerCase().startsWith(maker.toLowerCase())
      ? `${maker} ${model}`
      : model || maker;
  const parts = [app, os, phone].filter(Boolean);
  return parts.length > 0 ? `${parts.join(' · ')}\n---\n\n` : undefined;
}

export function supportMailBody(): string | undefined {
  let nativeVersion: string | null | undefined;
  let nativeBuild: string | null | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Application = require('expo-application') as {
      nativeApplicationVersion?: string | null;
      nativeBuildVersion?: string | null;
    };
    nativeVersion = Application.nativeApplicationVersion;
    nativeBuild = Application.nativeBuildVersion;
  } catch {
    // Optional in headless test environments.
  }
  let debug: { manufacturer?: string; model?: string; release?: string } | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AndroidDictation } = require('../../../modules/android-dictation/src') as {
      AndroidDictation?: {
        getDebugInfo?: () => { manufacturer?: string; model?: string; release?: string };
      } | null;
    };
    debug = AndroidDictation?.getDebugInfo?.();
  } catch {
    // Optional when native module is unavailable.
  }
  return buildSupportMailBody({
    version: nativeVersion ?? Constants.expoConfig?.version,
    build: nativeBuild,
    release: debug?.release,
    manufacturer: debug?.manufacturer,
    model: debug?.model,
  });
}
