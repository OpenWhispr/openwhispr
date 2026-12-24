import { Platform } from 'react-native';

const mockApiPost = jest.fn();
const mockLaunchImageLibraryAsync = jest.fn();
const mockResize = jest.fn();
const mockRenderAsync = jest.fn();
const mockSaveAsync = jest.fn();
const mockContextRelease = jest.fn();
const mockImageRelease = jest.fn();

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '1.5.0' } },
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: (...args: unknown[]) => mockLaunchImageLibraryAsync(...args),
}));
jest.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
  ImageManipulator: {
    manipulate: jest.fn(() => {
      const ctx = {
        resize: (...args: unknown[]) => {
          mockResize(...args);
          return ctx;
        },
        renderAsync: (...args: unknown[]) => mockRenderAsync(...args),
        release: () => mockContextRelease(),
      };
      return ctx;
    }),
  },
}));
jest.mock('@/lib/apiClient', () => {
  const actual = jest.requireActual('@/lib/apiClient');
  return {
    ...actual,
    api: { ...actual.api, post: (...args: unknown[]) => mockApiPost(...args) },
  };
});
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: null }) },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: null }) },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: { getState: () => ({ usage: null }) },
}));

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
    mockRenderAsync.mockResolvedValue({
      width: 1200,
      height: 800,
      saveAsync: (...args: unknown[]) => mockSaveAsync(...args),
      release: () => mockImageRelease(),
    });
    mockSaveAsync.mockResolvedValue({
      uri: 'file:///tmp/out.jpg',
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
      expect(diagnostics.os).toContain(Platform.OS === 'ios' ? 'iOS' : 'Android');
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

    it('reports cleanup as off when disabled', () => {
      const diagnostics = buildFeedbackDiagnostics({
        config: { defaultMode: 'cloud', cleanupEnabled: false },
        activeMode: 'cloud',
        user: verifiedUser,
        usage: null,
      });

      expect(diagnostics.cleanup).toBe('off');
      expect(diagnostics.plan).toBeUndefined();
    });
  });

  describe('pickScreenshotAssets', () => {
    it('returns up to the requested limit and ignores canceled picker sessions', async () => {
      mockLaunchImageLibraryAsync.mockResolvedValueOnce({ canceled: true, assets: null });
      expect(await pickScreenshotAssets(2)).toEqual([]);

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
    it('downscales images larger than 1600px on the longest side and strips data URI prefixes', async () => {
      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///tmp/out.jpg',
        width: 738,
        height: 1600,
        base64: 'data:image/jpeg;base64,Zm9vYmFy',
      });

      const encoded = await encodeScreenshot({
        uri: 'file:///screenshot.png',
        width: 1290,
        height: 2796,
      });

      expect(mockResize).toHaveBeenCalledWith({ height: 1600 });
      expect(mockSaveAsync).toHaveBeenCalledWith({
        format: 'jpeg',
        compress: 0.85,
        base64: true,
      });
      expect(encoded).toBe('Zm9vYmFy');
      expect(mockContextRelease).toHaveBeenCalledTimes(1);
      expect(mockImageRelease).toHaveBeenCalledTimes(1);
    });

    it('downscales in a fallback pass when picker omitted dimensions on a large image', async () => {
      mockRenderAsync
        .mockResolvedValueOnce({
          width: 3200,
          height: 1600,
          saveAsync: (...args: unknown[]) => mockSaveAsync(...args),
          release: () => mockImageRelease(),
        })
        .mockResolvedValueOnce({
          width: 1600,
          height: 800,
          saveAsync: (...args: unknown[]) => mockSaveAsync(...args),
          release: () => mockImageRelease(),
        });
      mockSaveAsync
        .mockResolvedValueOnce({
          uri: 'file:///tmp/first.jpg',
          width: 3200,
          height: 1600,
          base64: 'Zmlyc3Q=',
        })
        .mockResolvedValueOnce({
          uri: 'file:///tmp/second.jpg',
          width: 1600,
          height: 800,
          base64: 'c2Vjb25k',
        });

      const encoded = await encodeScreenshot({ uri: 'file:///unknown-size.heic' });

      expect(mockResize).toHaveBeenCalledWith({ width: 1600 });
      expect(encoded).toBe('c2Vjb25k');
    });

    it('rejects screenshots above the base64 byte cap with tooLarge', async () => {
      mockSaveAsync.mockResolvedValueOnce({
        uri: 'file:///tmp/huge.jpg',
        width: 1600,
        height: 1600,
        base64: 'a'.repeat(1_400_001),
      });

      await expect(
        encodeScreenshot({ uri: 'file:///huge.png', width: 1600, height: 1600 }),
      ).rejects.toEqual(expect.objectContaining({ name: 'ScreenshotError', reason: 'tooLarge' }));
    });

    it('wraps decode failures as unreadable', async () => {
      mockRenderAsync.mockRejectedValueOnce(new Error('bad image'));

      await expect(
        encodeScreenshot({ uri: 'file:///corrupt.png', width: 100, height: 100 }),
      ).rejects.toBeInstanceOf(ScreenshotError);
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

    it('maps 429, 401, 403 EMAIL_NOT_VERIFIED, and generic errors', async () => {
      mockApiPost.mockRejectedValueOnce(new ApiError('Slow down', 429));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'rate_limited' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Unauthorized', 401));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'session_expired' });

      mockApiPost.mockRejectedValueOnce(new ApiError('Verify email', 403, 'EMAIL_NOT_VERIFIED'));
      await expect(sendFeedback(payload)).resolves.toEqual({ status: 'email_not_verified' });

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
