import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Platform } from 'react-native';
import { api, ApiError } from '@/lib/apiClient';
import { isAccountRequiredError } from '@/lib/accountRequiredError';
import { cloudAccessFor, workflowSelection } from '@/lib/aiWorkflows';
import type { AuthUser } from '@/lib/authClient';
import {
  describeEngine,
  describeOs,
  type FeedbackDiagnostics,
  type FeedbackKind,
} from '@/lib/support';
import type { UsageInfo } from '@/data/remote/usageApi';
import type { ProcessingMode, UserConfig } from '@/types';

export const MAX_SCREENSHOTS = 3;
export const MAX_MESSAGE_LENGTH = 5000;

// The API refuses a screenshot above this; downscaling keeps a normal one far below it.
const SCREENSHOT_MAX_BASE64 = 1_400_000;
const SCREENSHOT_MAX_SIDE = 1600;
const SCREENSHOT_JPEG_QUALITY = 0.85;

export class ScreenshotError extends Error {
  constructor(readonly reason: 'unreadable' | 'tooLarge') {
    super(`Screenshot ${reason}`);
    this.name = 'ScreenshotError';
  }
}

export interface ScreenshotAsset {
  uri: string;
  width?: number;
  height?: number;
}

export type FeedbackSubmitResult =
  | { status: 'sent' }
  | { status: 'rate_limited' }
  | { status: 'payload_too_large' }
  | { status: 'email_not_verified' }
  | { status: 'session_expired' }
  | { status: 'failed' };

export interface FeedbackDiagnosticsSource {
  config: UserConfig | null;
  activeMode: ProcessingMode;
  user: AuthUser | null;
  usage: UsageInfo | null;
}

function getDeviceLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || undefined;
  } catch {
    return undefined;
  }
}

function getOsVersion(): string | number | undefined {
  if (Platform.OS === 'android') {
    const release = (Platform.constants as { Release?: string } | undefined)?.Release?.trim();
    if (release) return release;
    return Platform.Version ? `API ${Platform.Version}` : undefined;
  }
  return Platform.Version;
}

export function buildFeedbackDiagnostics({
  config,
  activeMode,
  user,
  usage,
}: FeedbackDiagnosticsSource): FeedbackDiagnostics {
  const cloudAccess = cloudAccessFor(user);
  const dictationSelection = workflowSelection(config, 'dictation', activeMode, cloudAccess);
  const cleanupEnabled = config?.cleanupEnabled ?? true;
  const cleanupSelection = workflowSelection(config, 'cleanup', activeMode, cloudAccess);

  const isPad = Platform.OS === 'ios' && 'isPad' in Platform && Boolean(Platform.isPad);

  return {
    appVersion: Constants.expoConfig?.version || undefined,
    os: describeOs({ os: Platform.OS, version: getOsVersion(), isPad }),
    locale: getDeviceLocale(),
    transcription: describeEngine(dictationSelection),
    cleanup: cleanupEnabled ? describeEngine(cleanupSelection) : 'off',
    plan: usage?.plan ? `${usage.plan}${usage.isTrial ? ' (trial)' : ''}` : undefined,
  };
}

export async function pickScreenshotAssets(limit: number): Promise<ScreenshotAsset[]> {
  if (limit <= 0) return [];
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: true,
    selectionLimit: limit,
  });
  if (result.canceled || !result.assets?.length) return [];
  return result.assets.slice(0, limit).map(({ uri, width, height }) => ({ uri, width, height }));
}

function stripDataUriPrefix(base64?: string): string {
  if (!base64) return '';
  const comma = base64.indexOf(',');
  return base64.startsWith('data:') && comma >= 0 ? base64.slice(comma + 1) : base64;
}

/** Bare base64 JPEG, downsampled during decode so full-resolution photos fit memory and the API cap. */
export async function encodeScreenshot(asset: ScreenshotAsset): Promise<string> {
  try {
    const context = ImageManipulator.manipulate(asset.uri, {
      maxWidth: SCREENSHOT_MAX_SIDE,
      maxHeight: SCREENSHOT_MAX_SIDE,
    });
    try {
      const rendered = await context.renderAsync();
      let tempUri: string | undefined;
      try {
        const saved = await rendered.saveAsync({
          format: SaveFormat.JPEG,
          compress: SCREENSHOT_JPEG_QUALITY,
          base64: true,
        });
        tempUri = saved.uri;
        const base64 = stripDataUriPrefix(saved.base64);
        if (!base64) throw new ScreenshotError('unreadable');
        if (base64.length > SCREENSHOT_MAX_BASE64) throw new ScreenshotError('tooLarge');
        return base64;
      } finally {
        rendered.release?.();
        if (tempUri) {
          FileSystem.deleteAsync(tempUri, { idempotent: true }).catch(() => {});
        }
      }
    } finally {
      context.release?.();
    }
  } catch (error) {
    if (error instanceof ScreenshotError) throw error;
    throw new ScreenshotError('unreadable');
  }
}

export async function sendFeedback(feedback: {
  kind: FeedbackKind;
  message: string;
  diagnostics?: FeedbackDiagnostics;
  /** Bare base64 JPEGs from encodeScreenshot. */
  screenshots: string[];
}): Promise<FeedbackSubmitResult> {
  try {
    await api.post('/api/feedback', feedback);
    return { status: 'sent' };
  } catch (error) {
    if (isAccountRequiredError(error)) throw error;
    if (error instanceof ApiError) {
      if (error.status === 429) return { status: 'rate_limited' };
      if (error.status === 413) return { status: 'payload_too_large' };
      if (error.status === 401) return { status: 'session_expired' };
      if (error.status === 403 && error.code === 'EMAIL_NOT_VERIFIED') {
        return { status: 'email_not_verified' };
      }
    }
    return { status: 'failed' };
  }
}
