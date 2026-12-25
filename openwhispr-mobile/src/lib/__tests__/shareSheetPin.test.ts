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

import { openPinToShareSheet } from '@/lib/shareSheetPin';
import { isShareSheetPinSetupFile, SHARE_SHEET_PIN_FILENAME } from '@/lib/shareSheetPinFile';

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
      expect(wavBytes.length).toBe(204);
      expect(wavBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(wavBytes.readUInt32LE(4)).toBe(196);
      expect(wavBytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(wavBytes.subarray(12, 16).toString('ascii')).toBe('fmt ');
      expect(wavBytes.readUInt32LE(16)).toBe(16);
      expect(wavBytes.readUInt16LE(20)).toBe(1);
      expect(wavBytes.readUInt16LE(22)).toBe(1);
      expect(wavBytes.readUInt32LE(24)).toBe(8000);
      expect(wavBytes.readUInt32LE(28)).toBe(16000);
      expect(wavBytes.readUInt16LE(32)).toBe(2);
      expect(wavBytes.readUInt16LE(34)).toBe(16);
      expect(wavBytes.subarray(36, 40).toString('ascii')).toBe('data');
      expect(wavBytes.readUInt32LE(40)).toBe(160);
      expect(wavBytes.subarray(44).every((byte) => byte === 0)).toBe(true);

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

    it('cleans up the temp file even when shareAsync rejects and swallows cleanup failures', async () => {
      mockShareAsync.mockRejectedValue(new Error('sheet failed'));
      mockDeleteAsync.mockRejectedValue(new Error('cleanup failed'));

      await expect(openPinToShareSheet()).rejects.toThrow('sheet failed');
      expect(mockDeleteAsync).toHaveBeenCalledWith(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`, {
        idempotent: true,
      });
    });

    it('cleans up and skips shareAsync when writeAsStringAsync fails', async () => {
      mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

      await expect(openPinToShareSheet()).rejects.toThrow('disk full');
      expect(mockShareAsync).not.toHaveBeenCalled();
      expect(mockDeleteAsync).toHaveBeenCalledWith(`file:///cache/${SHARE_SHEET_PIN_FILENAME}`, {
        idempotent: true,
      });
    });

    it('returns false without checking cacheDirectory or writing when sharing is unavailable', async () => {
      mockIsAvailableAsync.mockResolvedValue(false);
      mockCacheDirectory = null;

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

    it('throws when cacheDirectory is unavailable on iOS and sharing is available', async () => {
      mockCacheDirectory = null;

      await expect(openPinToShareSheet()).rejects.toThrow(/Cache directory unavailable/i);
      expect(mockWriteAsStringAsync).not.toHaveBeenCalled();
    });
  });
});
