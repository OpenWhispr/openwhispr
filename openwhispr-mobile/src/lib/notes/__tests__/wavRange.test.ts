import { Buffer } from 'buffer';
import * as FileSystem from 'expo-file-system/legacy';
import {
  discardEmptyRecording,
  EmptyWavRangeError,
  extractWavRange,
  splitWindows,
  splitWindowsAtSilence,
  WAV_HEADER_BYTES,
  wavByteRange,
} from '../wavRange';

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  deleteAsync: jest.fn(),
  EncodingType: { Base64: 'base64' },
  getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
}));

const fsMock = FileSystem as { cacheDirectory: string | null };

const FILE_BYTES = WAV_HEADER_BYTES + 320_000;

describe('wavByteRange', (): void => {
  it('maps milliseconds to byte offsets past the header', (): void => {
    expect(wavByteRange(1000, 3000, FILE_BYTES)).toEqual({ offset: 44 + 32_000, length: 64_000 });
  });

  it('clamps to the data in the file', (): void => {
    expect(wavByteRange(9000, 20_000, FILE_BYTES)).toEqual({
      offset: 44 + 288_000,
      length: 32_000,
    });
  });

  it('gives length 0 for an empty range or a start beyond the end', (): void => {
    expect(wavByteRange(5000, 5000, FILE_BYTES).length).toBe(0);
    expect(wavByteRange(20_000, 30_000, FILE_BYTES).length).toBe(0);
  });

  it('aligns to whole samples', (): void => {
    const { offset, length } = wavByteRange(1, 3, FILE_BYTES);
    expect((offset - WAV_HEADER_BYTES) % 2).toBe(0);
    expect(length % 2).toBe(0);
  });
});

describe('splitWindows', (): void => {
  it('splits long windows and keeps a long enough remainder', (): void => {
    expect(splitWindows([{ startMs: 0, endMs: 250_000 }], 120_000, 2000)).toEqual([
      { startMs: 0, endMs: 120_000 },
      { startMs: 120_000, endMs: 240_000 },
      { startMs: 240_000, endMs: 250_000 },
    ]);
  });

  it('returns nothing for a non-positive maxMs or non-finite bounds', (): void => {
    expect(splitWindows([{ startMs: 0, endMs: 10_000 }], 0, 2000)).toEqual([]);
    expect(splitWindows([{ startMs: 0, endMs: NaN }], 120_000, 2000)).toEqual([]);
  });

  it('keeps a known unsent replay tail in both splitting paths', async () => {
    const tail = { startMs: 3000, endMs: 3300, replayTail: true } as const;
    const windows = [{ startMs: 0, endMs: 1500 }, tail];
    expect(splitWindows(windows, 120_000, 2000)).toEqual([tail]);
    (FileSystem.getInfoAsync as jest.Mock).mockResolvedValueOnce({
      exists: true,
      size: FILE_BYTES,
    });
    expect(await splitWindowsAtSilence('file:///source.wav', windows, 120_000, 2000)).toEqual([
      tail,
    ]);
  });

  it('drops pieces shorter than the minimum, remainders included', (): void => {
    expect(splitWindows([{ startMs: 0, endMs: 1500 }], 120_000, 2000)).toEqual([]);
    expect(splitWindows([{ startMs: 0, endMs: 121_000 }], 120_000, 2000)).toEqual([
      { startMs: 0, endMs: 120_000 },
    ]);
  });
});

describe('extractWavRange', (): void => {
  beforeEach((): void => {
    jest.clearAllMocks();
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      uri: 'file:///source.wav',
      size: FILE_BYTES,
      modificationTime: 0,
    });
  });

  it('writes a valid header and exactly the requested bytes', async (): Promise<void> => {
    const data = Buffer.alloc(64_000, 7);
    jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue(data.toString('base64'));

    const uri = await extractWavRange('file:///source.wav', 1000, 3000);

    expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith('file:///source.wav', {
      encoding: 'base64',
      position: 44 + 32_000,
      length: 64_000,
    });
    expect(uri).toMatch(/^file:\/\/\/cache\/.+\.wav$/);
    const [dest, base64] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0];
    expect(dest).toBe(uri);
    const written = Buffer.from(base64, 'base64');
    expect(written.length).toBe(44 + 64_000);
    expect(written.toString('ascii', 0, 4)).toBe('RIFF');
    expect(written.readUInt32LE(4)).toBe(36 + 64_000);
    expect(written.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(written.readUInt32LE(16)).toBe(16);
    expect(written.readUInt16LE(20)).toBe(1);
    expect(written.readUInt16LE(22)).toBe(1);
    expect(written.readUInt32LE(24)).toBe(16_000);
    expect(written.readUInt32LE(28)).toBe(32_000);
    expect(written.readUInt16LE(32)).toBe(2);
    expect(written.readUInt16LE(34)).toBe(16);
    expect(written.toString('ascii', 36, 40)).toBe('data');
    expect(written.readUInt32LE(40)).toBe(64_000);
    expect(written.subarray(44).equals(data)).toBe(true);
  });

  it('rejects an empty read without writing a header-only file', async (): Promise<void> => {
    jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue('');
    await expect(extractWavRange('file:///source.wav', 1000, 3000)).rejects.toThrow();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  });

  it('trims a short read to whole samples', async (): Promise<void> => {
    jest
      .mocked(FileSystem.readAsStringAsync)
      .mockResolvedValue(Buffer.alloc(101, 1).toString('base64'));
    await extractWavRange('file:///source.wav', 1000, 3000);
    const written = Buffer.from(
      jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1],
      'base64',
    );
    expect(written.length).toBe(44 + 100);
    expect(written.readUInt32LE(40)).toBe(100);
    expect(written.readUInt32LE(4)).toBe(36 + 100);
  });

  it('deletes the destination and rethrows when the write fails', async (): Promise<void> => {
    jest
      .mocked(FileSystem.readAsStringAsync)
      .mockResolvedValue(Buffer.alloc(64, 1).toString('base64'));
    const failure = new Error('disk full');
    jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValue(failure);
    jest.mocked(FileSystem.deleteAsync).mockRejectedValue(new Error('gone'));
    await expect(extractWavRange('file:///source.wav', 1000, 3000)).rejects.toBe(failure);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/cache\/.+\.wav$/),
      { idempotent: true },
    );
  });

  it('rejects when there is no cache directory', async (): Promise<void> => {
    fsMock.cacheDirectory = null;
    try {
      await expect(extractWavRange('file:///source.wav', 1000, 3000)).rejects.toThrow();
    } finally {
      fsMock.cacheDirectory = 'file:///cache/';
    }
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  });

  it('rejects a non-finite range', async (): Promise<void> => {
    await expect(extractWavRange('file:///source.wav', NaN, 3000)).rejects.toThrow();
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled();
  });

  it('rejects an empty range without writing a file', async (): Promise<void> => {
    await expect(extractWavRange('file:///source.wav', 20_000, 30_000)).rejects.toThrow();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  });

  it('tells a range with no audio apart from a failure to read or write it', async (): Promise<void> => {
    await expect(extractWavRange('file:///source.wav', 20_000, 30_000)).rejects.toBeInstanceOf(
      EmptyWavRangeError,
    );
    jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue('');
    await expect(extractWavRange('file:///source.wav', 1000, 3000)).rejects.toBeInstanceOf(
      EmptyWavRangeError,
    );
    jest.mocked(FileSystem.readAsStringAsync).mockRejectedValue(new Error('read failed'));
    await expect(extractWavRange('file:///source.wav', 1000, 3000)).rejects.not.toBeInstanceOf(
      EmptyWavRangeError,
    );
  });
});

describe('discardEmptyRecording', (): void => {
  beforeEach((): void => {
    jest.clearAllMocks();
    jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined);
  });

  it('returns true without deleting when the file is missing', async (): Promise<void> => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: false,
      isDirectory: false,
      uri: 'file:///missing.wav',
    });
    await expect(discardEmptyRecording('file:///missing.wav')).resolves.toBe(true);
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('deletes and returns true for header-only WAV files (<= 44 bytes)', async (): Promise<void> => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      uri: 'file:///empty.wav',
      size: WAV_HEADER_BYTES,
      modificationTime: 0,
    });
    await expect(discardEmptyRecording('file:///empty.wav')).resolves.toBe(true);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///empty.wav', { idempotent: true });
  });

  it('keeps files with audio data (> 44 bytes) and returns false', async (): Promise<void> => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      uri: 'file:///audio.wav',
      size: WAV_HEADER_BYTES + 2,
      modificationTime: 0,
    });
    await expect(discardEmptyRecording('file:///audio.wav')).resolves.toBe(false);
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('propagates read errors without deleting the file', async (): Promise<void> => {
    jest.mocked(FileSystem.getInfoAsync).mockRejectedValue(new Error('io error'));
    await expect(discardEmptyRecording('file:///audio.wav')).rejects.toThrow('io error');
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });
});
