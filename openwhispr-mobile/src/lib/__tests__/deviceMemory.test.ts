const mockIsAvailable = jest.fn(() => true);
const mockDeviceInfo = jest.fn();

jest.mock('../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: {
    isAvailable: () => mockIsAvailable(),
    deviceInfo: () => mockDeviceInfo(),
  },
}));

import { GIB, getDeviceTotalMemoryBytes, resetDeviceMemoryCacheForTests } from '../deviceMemory';

describe('getDeviceTotalMemoryBytes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetDeviceMemoryCacheForTests();
    mockIsAvailable.mockReturnValue(true);
  });

  it('caches totalMemoryBytes and deduplicates concurrent lookups', async () => {
    let resolveInfo!: (value: { totalMemoryBytes: number }) => void;
    mockDeviceInfo.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInfo = resolve;
      }),
    );

    const first = getDeviceTotalMemoryBytes();
    const second = getDeviceTotalMemoryBytes();
    resolveInfo({ totalMemoryBytes: 4 * GIB });

    await expect(Promise.all([first, second])).resolves.toEqual([4 * GIB, 4 * GIB]);
    expect(mockDeviceInfo).toHaveBeenCalledTimes(1);

    await expect(getDeviceTotalMemoryBytes()).resolves.toBe(4 * GIB);
    expect(mockDeviceInfo).toHaveBeenCalledTimes(1);
  });

  it('returns null when ParakeetASR is unavailable, rejects, or reports non-positive bytes', async () => {
    mockIsAvailable.mockReturnValue(false);
    await expect(getDeviceTotalMemoryBytes()).resolves.toBeNull();
    expect(mockDeviceInfo).not.toHaveBeenCalled();

    resetDeviceMemoryCacheForTests();
    mockIsAvailable.mockReturnValue(true);
    mockDeviceInfo.mockRejectedValueOnce(new Error('bridge error'));
    await expect(getDeviceTotalMemoryBytes()).resolves.toBeNull();

    resetDeviceMemoryCacheForTests();
    mockDeviceInfo.mockResolvedValueOnce({ totalMemoryBytes: 0 });
    await expect(getDeviceTotalMemoryBytes()).resolves.toBeNull();
  });
});
