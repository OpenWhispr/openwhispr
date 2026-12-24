import Constants from 'expo-constants';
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
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useUsageStore } from '@/store/useUsageStore';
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
  | { status: 'email_not_verified' }
  | { status: 'session_expired' }
  | { status: 'failed' };

function getDeviceLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || undefined;
  } catch {
    return undefined;
  }
}

export interface FeedbackDiagnosticsSource {
  config: UserConfig | null;
  activeMode: ProcessingMode;
  user: AuthUser | null;
  usage: UsageInfo | null;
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
    os: describeOs({ os: Platform.OS, version: Platform.Version, isPad }),
    locale: getDeviceLocale(),
    transcription: describeEngine(dictationSelection),
    cleanup: cleanupEnabled ? describeEngine(cleanupSelection) : 'off',
    plan: usage?.plan ? `${usage.plan}${usage.isTrial ? ' (trial)' : ''}` : undefined,
  };
}

export function collectFeedbackDiagnostics(): FeedbackDiagnostics {
  return buildFeedbackDiagnostics({
    config: useConfigStore.getState().config,
    activeMode: useProcessingModeStore.getState().activeMode,
    user: useAuthStore.getState().user,
    usage: useUsageStore.getState().usage,
  });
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

function resizeTarget(width?: number, height?: number): { width?: number; height?: number } | null {
  if (!width || !height || Math.max(width, height) <= SCREENSHOT_MAX_SIDE) return null;
  return width >= height ? { width: SCREENSHOT_MAX_SIDE } : { height: SCREENSHOT_MAX_SIDE };
}

function stripDataUriPrefix(base64?: string): string {
  if (!base64) return '';
  const comma = base64.indexOf(',');
  return base64.startsWith('data:') && comma >= 0 ? base64.slice(comma + 1) : base64;
}

async function renderAndSaveJpeg(
  uri: string,
  target: { width?: number; height?: number } | null,
): Promise<{ base64: string; width: number; height: number }> {
  const context = ImageManipulator.manipulate(uri);
  try {
    if (target) context.resize(target);
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: SCREENSHOT_JPEG_QUALITY,
        base64: true,
      });
      return {
        base64: stripDataUriPrefix(saved.base64),
        width: saved.width || rendered.width,
        height: saved.height || rendered.height,
      };
    } finally {
      rendered.release?.();
    }
  } finally {
    context.release?.();
  }
}

/** Bare base64 JPEG, downscaled so a full-resolution screenshot fits the request body. */
export async function encodeScreenshot(asset: ScreenshotAsset): Promise<string> {
  try {
    const initialTarget = resizeTarget(asset.width, asset.height);
    let result = await renderAndSaveJpeg(asset.uri, initialTarget);
    // If the picker omitted dimensions on a large photo, downscale now that we know them.
    if (!initialTarget) {
      const fallbackTarget = resizeTarget(result.width, result.height);
      if (fallbackTarget) {
        result = await renderAndSaveJpeg(asset.uri, fallbackTarget);
      }
    }
    if (!result.base64) throw new ScreenshotError('unreadable');
    if (result.base64.length > SCREENSHOT_MAX_BASE64) throw new ScreenshotError('tooLarge');
    return result.base64;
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
      if (error.status === 401) return { status: 'session_expired' };
      if (error.status === 403 && error.code === 'EMAIL_NOT_VERIFIED') {
        return { status: 'email_not_verified' };
      }
    }
    return { status: 'failed' };
  }
}
