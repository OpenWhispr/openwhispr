import { Platform } from 'react-native';

const mockApiPost = jest.fn();
const mockLaunchImageLibraryAsync = jest.fn();
const mockManipulate = jest.fn();
const mockRenderAsync = jest.fn();
const mockSaveAsync = jest.fn();
const mockContextRelease = jest.fn();
const mockImageRelease = jest.fn();
const mockDeleteAsync = jest.fn().mockResolvedValue(undefined);

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '1.5.0' } },
}));
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...args),
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: (...args: unknown[]) => mockLaunchImageLibraryAsync(...args),
}));
jest.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
  ImageManipulator: {
    manipulate: (...args: unknown[]) => {
      mockManipulate(...args);
      return {
        renderAsync: (...renderArgs: unknown[]) => mockRenderAsync(...renderArgs),
        release: () => mockContextRelease(),
      };
    },
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ sessionCookie: null }) },
}));
jest.mock('@/lib/apiClient', () => {
  const actual = jest.requireActual('@/lib/apiClient');
  return {
    ...actual,
    api: { ...actual.api, post: (...args: unknown[]) => mockApiPost(...args) },
  };
});

import { ApiError } from '@/lib/apiClient';
import {
  buildFeedbackDiagnostics,
  encodeScreenshot,
  pickScreenshotAssets,
  ScreenshotError,
  sendFeedback,
} from '@/lib/feedbackApi';
import type { UsageInfo } from '@/data/remote/usageApi';

const verifiedUser = {
  id: 'u-1',
  email: 'sam@example.com',
  emailVerified: true,
  isAnonymous: false,
};

const trialUsage: UsageInfo = {
  billingUserId: 'u-1',
  wordsUsed: 10,
  wordsRemaining: 1990,
  limit: 2000,
  plan: 'pro',
  status: 'trialing',
  isSubscribed: true,
  isTrial: true,
  trialDaysLeft: 7,
  currentPeriodEnd: null,
  billingInterval: 'monthly',
  resetAt: '2026-12-31T00:00:00Z',
};

describe('feedbackApi', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDeleteAsync.mockResolvedValue(undefined);
    mockRenderAsync.mockResolvedValue({
      width: 1200,
      height: 800,
      saveAsync: (...args: unknown[]) => mockSaveAsync(...args),
      release: () => mockImageRelease(),
    });
    mockSaveAsync.mockResolvedValue({
      uri: 'file:///cache/ImageManipulator/out.jpg',
      width: 1200,
      height: 800,
      base64: 'YWJjMTIz',
    });
  });

  describe('buildFeedbackDiagnostics', () => {
    it('collects cloud defaults and trial plan without leaking sensitive details', () => {
      const diagnostics = buildFeedbackDiagnostics({
        config: { defaultMode: 'cloud', cleanupEnabled: true },
        activeMode: 'cloud',
        user: verifiedUser,
        usage: trialUsage,
      });

      expect(diagnostics).toMatchObject({
        appVersion: '1.5.0',
        transcription: 'openwhispr',
        cleanup: 'openwhispr',
        plan: 'pro (trial)',
      });
      expect(diagnostics.os).toBe(Platform.Version ? `iOS ${Platform.Version}` : 'iOS');
    });

    it('uses Platform.constants.Release on Android and falls back to API level', () => {
      const originalOs = Platform.OS;
      const originalVersion = Platform.Version;
      const originalConstants = Platform.constants;
      try {
        Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
        Object.defineProperty(Platform, 'Version', { value: 35, configurable: true });
        Object.defineProperty(Platform, 'constants', {
          value: { Release: '15' },
          configurable: true,
        });

        expect(
          buildFeedbackDiagnostics({
            config: { defaultMode: 'cloud' },
            activeMode: 'cloud',
            user: verifiedUser,
            usage: null,
          }).os,
        ).toBe('Android 15');

        Object.defineProperty(Platform, 'constants', { value: {}, configurable: true });
        expect(
          buildFeedbackDiagnostics({
            config: { defaultMode: 'cloud' },
            activeMode: 'cloud',
            user: verifiedUser,
            usage: null,
          }).os,
        ).toBe('Android API 35');
      } finally {
        Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
        Object.defineProperty(Platform, 'Version', { value: originalVersion, configurable: true });
        Object.defineProperty(Platform, 'constants', {
          value: originalConstants,
          configurable: true,
        });
      }
    });

    it('reports local models and hides custom provider names/endpoints', () => {
      const diagnostics = buildFeedbackDiagnostics({
        config: {
          defaultMode: 'providers',
          cleanupEnabled: true,
          inference: {
            dictation: { mode: 'local', modelId: 'parakeet-v3' },
            cleanup: {
              mode: 'providers',
              providerId: 'custom',
              modelId: 'internal-secret-model',
              endpoint: 'https://llm.corp.internal/v1',
            },
          },
        },
        activeMode: 'providers',
        user: verifiedUser,
        usage: { ...trialUsage, plan: 'free', isTrial: false },
      });

      expect(diagnostics.transcription).toBe('local · parakeet-v3');
      expect(diagnostics.cleanup).toBe('providers');
      expect(diagnostics.plan).toBe('free');
    });

    it('reports cleanup as off when disabled and local for signed-out private mode', () => {
      expect(
        buildFeedbackDiagnostics({
          config: { defaultMode: 'cloud', cleanupEnabled: false },
          activeMode: 'cloud',
          user: verifiedUser,
          usage: null,
        }),
      ).toMatchObject({ cleanup: 'off', plan: undefined });

      expect(
        buildFeedbackDiagnostics({
          config: { defaultMode: 'private', cleanupEnabled: true },
          activeMode: 'private',
          user: null,
          usage: null,
        }),
      ).toMatchObject({ transcription: 'local', cleanup: 'local' });
    });
  });

  describe('pickScreenshotAssets', () => {
    it('returns empty without calling picker when limit <= 0 or picker is canceled', async () => {
      expect(await pickScreenshotAssets(0)).toEqual([]);
      expect(mockLaunchImageLibraryAsync).not.toHaveBeenCalled();

      mockLaunchImageLibraryAsync.mockResolvedValueOnce({ canceled: true, assets: null });
      expect(await pickScreenshotAssets(2)).toEqual([]);

      mockLaunchImageLibraryAsync.mockResolvedValueOnce({ canceled: false, assets: [] });
      expect(await pickScreenshotAssets(2)).toEqual([]);
    });

    it('returns up to the requested limit', async () => {
      mockLaunchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///1.png', width: 100, height: 200 },
          { uri: 'file:///2.png', width: 300, height: 400 },
          { uri: 'file:///3.png', width: 500, height: 600 },
        ],
      });
      expect(await pickScreenshotAssets(2)).toEqual([
        { uri: 'file:///1.png', width: 100, height: 200 },
        { uri: 'file:///2.png', width: 300, height: 400 },
      ]);
      expect(mockLaunchImageLibraryAsync).toHaveBeenLastCalledWith({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: 2,
      });
    });
  });

  describe('encodeScreenshot', () => {
    it('downsamples during decode, strips data URI prefixes, and cleans up the cache file', async () => {
      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///cache/ImageManipulator/out.jpg',
        width: 738,
        height: 1600,
        base64: 'data:image/jpeg;base64,Zm9vYmFy',
      });

      const encoded = await encodeScreenshot({
        uri: 'file:///screenshot.png',
        width: 1290,
        height: 2796,
      });

      expect(mockManipulate).toHaveBeenCalledWith('file:///screenshot.png', {
        maxWidth: 1600,
        maxHeight: 1600,
      });
      expect(mockSaveAsync).toHaveBeenCalledWith({
        format: 'jpeg',
        compress: 0.85,
        base64: true,
      });
      expect(encoded).toBe('Zm9vYmFy');
      expect(mockContextRelease).toHaveBeenCalledTimes(1);
      expect(mockImageRelease).toHaveBeenCalledTimes(1);
      expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/ImageManipulator/out.jpg', {
        idempotent: true,
      });
    });

    it('enforces the exact 1,400,000-char base64 cap and still deletes the temp file on tooLarge', async () => {
      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///cache/ImageManipulator/exact.jpg',
        width: 1600,
        height: 1600,
        base64: 'a'.repeat(1_400_000),
      });
      await expect(encodeScreenshot({ uri: 'file:///exact.png' })).resolves.toHaveLength(1_400_000);

      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///cache/ImageManipulator/huge.jpg',
        width: 1600,
        height: 1600,
        base64: 'a'.repeat(1_400_001),
      });
      await expect(encodeScreenshot({ uri: 'file:///huge.png' })).rejects.toEqual(
        expect.objectContaining({ name: 'ScreenshotError', reason: 'tooLarge' }),
      );
      expect(mockDeleteAsync).toHaveBeenCalledWith('file:///cache/ImageManipulator/huge.jpg', {
        idempotent: true,
      });
    });

    it('rejects empty base64 and wraps decode/save errors as unreadable while releasing refs', async () => {
      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///cache/ImageManipulator/empty.jpg',
        width: 100,
        height: 100,
        base64: '',
      });
      await expect(encodeScreenshot({ uri: 'file:///empty.png' })).rejects.toEqual(
        expect.objectContaining({ name: 'ScreenshotError', reason: 'unreadable' }),
      );
      expect(mockImageRelease).toHaveBeenCalledTimes(1);
      expect(mockContextRelease).toHaveBeenCalledTimes(1);

      mockRenderAsync.mockRejectedValueOnce(new Error('bad image'));
      await expect(encodeScreenshot({ uri: 'file:///corrupt.png' })).rejects.toBeInstanceOf(
        ScreenshotError,
      );
      expect(mockContextRelease).toHaveBeenCalledTimes(2);
    });
  });

  describe('sendFeedback', () => {
    const payload = {
      kind: 'problem' as const,
      message: 'Something broke',
      diagnostics: { appVersion: '1.5.0', os: 'iOS 18.4' },
      screenshots: ['YWJj'],
    };

    it('posts to /api/feedback and returns sent on success', async () => {
      mockApiPost.mockResolvedValueOnce({ ok: true });
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'sent' });
      expect(mockApiPost).toHaveBeenCalledWith('/api/feedback', payload);
    });

    it('maps 429, 413, 401, 403 EMAIL_NOT_VERIFIED, other 403/500, and network errors', async () => {
      mockApiPost.mockRejectedValueOnce(new ApiError('Slow down', 429));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'rate_limited' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Too large', 413));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'payload_too_large' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Unauthorized', 401));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'session_expired' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Verify email', 403, 'EMAIL_NOT_VERIFIED'));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'email_not_verified' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Forbidden', 403, 'OTHER'));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'failed' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Server error', 500));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'failed' });

      mockApiPost.mockRejectedValueOnce(new Error('Network request failed'));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'failed' });
    });

    it('rethrows 403 ACCOUNT_REQUIRED for the caller to handle', async () => {
      const accountRequired = new ApiError('Account required', 403, 'ACCOUNT_REQUIRED');
      mockApiPost.mockRejectedValueOnce(accountRequired);

      await expect(sendFeedback(payload)).rejects.toBe(accountRequired);
    });
  });
});
