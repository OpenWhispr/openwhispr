import { Platform } from 'react-native';

const mockWriteAsStringAsync = jest.fn(async (..._args: unknown[]) => undefined);
const mockDeleteAsync = jest.fn(async (..._args: unknown[]) => undefined);
const mockIsAvailableAsync = jest.fn(async () => true);
const mockShareAsync = jest.fn(async (..._args: unknown[]) => undefined);

let mockCacheDirectory: string | null = 'file:///cache/';

jest.mock('expo-file-system/legacy', () => ({
  get cacheDirectory() {
    return mockCacheDirectory;
  },
  EncodingType: {
    Base64: 'base64',
    UTF8: 'utf8',
  },
  writeAsStringAsync: (...args: unknown[]) => mockWriteAsStringAsync(...args),
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...args),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: () => mockIsAvailableAsync(),
  shareAsync: (...args: unknown[]) => mockShareAsync(...args),
}));

import {
  isShareSheetPinSetupFile,
  openPinToShareSheet,
  SHARE_SHEET_PIN_FILENAME,
} from '@/lib/shareSheetPin';

describe('shareSheetPin', () => {
  const originalPlatformOS = Platform.OS;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheDirectory = 'file:///cache/';
    mockIsAvailableAsync.mockResolvedValue(true);
    mockWriteAsStringAsync.mockResolvedValue(undefined);
    mockShareAsync.mockResolvedValue(undefined);
    mockDeleteAsync.mockResolvedValue(undefined);
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalPlatformOS, configurable: true });
  });

  describe('isShareSheetPinSetupFile', () => {
    it('matches the setup filename case-insensitively across bare names and paths', () => {
      expect(isShareSheetPinSetupFile(SHARE_SHEET_PIN_FILENAME)).toBe(true);
      expect(isShareSheetPinSetupFile('openwhispr-share-setup.wav')).toBe(true);
      expect(isShareSheetPinSetupFile('  /tmp/OpenWhispr-Share-Setup.WAV  ')).toBe(true);
      expect(isShareSheetPinSetupFile('C:\\cache\\OpenWhispr-Share-Setup.wav')).toBe(true);
    });

    it('rejects unrelated audio files and empty values', () => {
      expect(isShareSheetPinSetupFile('WhatsApp Audio 2026-12-14.opus')).toBe(false);
      expect(isShareSheetPinSetupFile('OpenWhispr-Share-Setup.wav.bak')).toBe(false);
      expect(isShareSheetPinSetupFile('')).toBe(false);
      expect(isShareSheetPinSetupFile('   ')).toBe(false);
      expect(isShareSheetPinSetupFile(null)).toBe(false);
      expect(isShareSheetPinSetupFile(undefined)).toBe(false);
    });
  });

  describe('openPinToShareSheet', () => {
    it('writes a valid silent RIFF/WAVE file, opens the iOS Share Sheet, and cleans up the temp file', async () => {
      const opened = await openPinToShareSheet();

      expect(opened).toBe(true);
      expect(mockWriteAsStringAsync).toHaveBeenCalledTimes(1);
      const [writtenUri, base64Payload, writeOpts] = mockWriteAsStringAsync.mock.calls[0] as [
        string,
        string,
        { encoding: string },
      ];
      expect(writtenUri).toBe(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`);
      expect(writeOpts).toEqual({ encoding: 'base64' });

      const wavBytes = Buffer.from(base64Payload, 'base64');
      expect(wavBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(wavBytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(wavBytes.subarray(12, 16).toString('ascii')).toBe('fmt ');
      expect(wavBytes.subarray(36, 40).toString('ascii')).toBe('data');
      expect(wavBytes.readUInt32LE(4)).toBe(wavBytes.length - 8);
      expect(wavBytes.readUInt32LE(40)).toBe(wavBytes.length - 44);
      expect(wavBytes.length).toBeGreaterThan(44);

      expect(mockShareAsync).toHaveBeenCalledWith(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`, {
        UTI: 'com.microsoft.waveform-audio',
        mimeType: 'audio/wav',
      });
      expect(mockDeleteAsync).toHaveBeenCalledWith(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`, {
        idempotent: true,
      });
    });

    it('normalizes cacheDirectory without a trailing slash', async () => {
      mockCacheDirectory = 'file:///cache';
      await openPinToShareSheet();

      expect(mockShareAsync).toHaveBeenCalledWith(
        `file:///cache/${SHARE_SHEET_PIN_FILENAME}`,
        expect.any(Object),
      );
    });

    it('cleans up the temp file even when shareAsync rejects', async () => {
      mockShareAsync.mockRejectedValue(new Error('sheet failed'));

      await expect(openPinToShareSheet()).rejects.toThrow('sheet failed');
      expect(mockDeleteAsync).toHaveBeenCalledWith(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`, {
        idempotent: true,
      });
    });

    it('returns false without writing when sharing is unavailable', async () => {
      mockIsAvailableAsync.mockResolvedValue(false);

      await expect(openPinToShareSheet()).resolves.toBe(false);
      expect(mockWriteAsStringAsync).not.toHaveBeenCalled();
      expect(mockShareAsync).not.toHaveBeenCalled();
      expect(mockDeleteAsync).not.toHaveBeenCalled();
    });

    it('returns false on non-iOS platforms without touching the filesystem', async () => {
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

      await expect(openPinToShareSheet()).resolves.toBe(false);
      expect(mockIsAvailableAsync).not.toHaveBeenCalled();
      expect(mockWriteAsStringAsync).not.toHaveBeenCalled();
    });

    it('throws when cacheDirectory is unavailable on iOS', async () => {
      mockCacheDirectory = null;

      await expect(openPinToShareSheet()).rejects.toThrow(/Cache directory unavailable/i);
      expect(mockWriteAsStringAsync).not.toHaveBeenCalled();
    });
  });
});
