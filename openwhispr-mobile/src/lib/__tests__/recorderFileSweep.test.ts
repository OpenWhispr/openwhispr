import { sweepStaleRecorderFiles } from '../recorderFileSweep';

const mockReadDirectory = jest.fn();
const mockGetInfo = jest.fn();
const mockDelete = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///caches/',
  readDirectoryAsync: (...args: unknown[]) => mockReadDirectory(...args),
  getInfoAsync: (...args: unknown[]) => mockGetInfo(...args),
  deleteAsync: (...args: unknown[]) => mockDelete(...args),
}));

const NOW_MS = 1_800_000_000_000;
const DAY_S = 24 * 60 * 60;
const OLD = 'recording-0A1B2C3D-0000-4000-8000-1234567890AB.wav';
const FRESH = 'recording-FFFFFFFF-0000-4000-8000-1234567890AB.wav';

beforeEach(() => {
  jest.clearAllMocks();
  mockDelete.mockResolvedValue(undefined);
  mockGetInfo.mockImplementation(async (uri: string) => ({
    exists: true,
    modificationTime: NOW_MS / 1000 - (uri.includes('FFFFFFFF') ? 60 : DAY_S + 60),
  }));
});

describe('sweepStaleRecorderFiles', () => {
  it('deletes only recorder files older than a day', async () => {
    mockReadDirectory.mockResolvedValue([OLD, FRESH, 'transcript-audio', 'recording-notes.txt']);
    await expect(sweepStaleRecorderFiles(NOW_MS)).resolves.toBe(1);
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockReadDirectory).toHaveBeenCalledWith('file:///caches/ExpoAudio/');
    expect(mockDelete).toHaveBeenCalledWith(`file:///caches/ExpoAudio/${OLD}`, {
      idempotent: true,
    });
  });

  it('carries on past a file it cannot read', async () => {
    const other = 'recording-0A1B2C3D-1111-4000-8000-1234567890AB.m4a';
    mockReadDirectory.mockResolvedValue([OLD, other]);
    mockGetInfo.mockRejectedValueOnce(new Error('unreadable'));
    await expect(sweepStaleRecorderFiles(NOW_MS)).resolves.toBe(1);
    expect(mockDelete).toHaveBeenCalledWith(`file:///caches/ExpoAudio/${other}`, {
      idempotent: true,
    });
  });

  it('never throws when the folder does not exist yet', async () => {
    mockReadDirectory.mockRejectedValue(new Error('denied'));
    await expect(sweepStaleRecorderFiles(NOW_MS)).resolves.toBe(0);
  });
});
