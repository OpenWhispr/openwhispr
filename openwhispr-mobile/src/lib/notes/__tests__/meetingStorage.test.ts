import {
  checkMeetingStorage,
  classifyMeetingStorage,
  LOW_FREE_BYTES,
  MIN_FREE_BYTES,
} from '../meetingStorage';

const mockFree = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  getFreeDiskStorageAsync: () => mockFree(),
}));

describe('classifyMeetingStorage', () => {
  it('is ok with room for more than an hour', () => {
    expect(classifyMeetingStorage(LOW_FREE_BYTES)).toEqual({ level: 'ok' });
  });

  it('is low with the minutes that fit above the floor', () => {
    // One minute of 16 kHz mono PCM16 is 1.92 MB.
    expect(classifyMeetingStorage(MIN_FREE_BYTES + 1_920_000 * 10 + 5)).toEqual({
      level: 'low',
      minutes: 10,
    });
  });

  it('is full under the floor', () => {
    expect(classifyMeetingStorage(MIN_FREE_BYTES - 1)).toEqual({ level: 'full' });
  });

  it('is full when not even a minute fits above the floor', () => {
    expect(classifyMeetingStorage(MIN_FREE_BYTES + 1_000_000)).toEqual({ level: 'full' });
    expect(classifyMeetingStorage(MIN_FREE_BYTES + 1_920_000)).toEqual({
      level: 'low',
      minutes: 1,
    });
  });

  it('never blocks on a reading that is not a number', () => {
    expect(classifyMeetingStorage(Number.NaN)).toEqual({ level: 'ok' });
  });
});

describe('checkMeetingStorage', () => {
  it('reads the free space', async () => {
    mockFree.mockResolvedValue(1024);
    await expect(checkMeetingStorage()).resolves.toEqual({ level: 'full' });
  });

  it('never blocks a meeting when the read fails', async () => {
    mockFree.mockRejectedValue(new Error('unavailable'));
    await expect(checkMeetingStorage()).resolves.toEqual({ level: 'ok' });
  });
});
