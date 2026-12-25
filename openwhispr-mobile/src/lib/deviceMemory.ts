export const GIB = 1024 * 1024 * 1024;

type ParakeetDeviceInfoModule = {
  ParakeetASR?: {
    isAvailable?: () => boolean;
    deviceInfo?: () => Promise<{ totalMemoryBytes?: number }>;
  };
};

let cachedTotalMemoryBytes: number | null | undefined;
let memoryLookupPromise: Promise<number | null> | null = null;

function readNativeTotalMemoryBytes(): Promise<number | null> {
  try {
    const mod = require('../../modules/parakeet-asr/src') as ParakeetDeviceInfoModule;
    const parakeet = mod.ParakeetASR;
    if (!parakeet?.isAvailable?.() || typeof parakeet.deviceInfo !== 'function') {
      return Promise.resolve(null);
    }
    return parakeet
      .deviceInfo()
      .then((info) =>
        typeof info?.totalMemoryBytes === 'number' && info.totalMemoryBytes > 0
          ? info.totalMemoryBytes
          : null,
      )
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

/**
 * Returns total physical RAM in bytes on native iOS builds (cached per process), or `null`
 * off-iOS / in Expo Go / when unavailable. Deduplicates concurrent lookups.
 */
export function getDeviceTotalMemoryBytes(): Promise<number | null> {
  if (cachedTotalMemoryBytes !== undefined) {
    return Promise.resolve(cachedTotalMemoryBytes);
  }
  if (!memoryLookupPromise) {
    memoryLookupPromise = readNativeTotalMemoryBytes().then((bytes) => {
      cachedTotalMemoryBytes = bytes;
      memoryLookupPromise = null;
      return bytes;
    });
  }
  return memoryLookupPromise;
}

export function resetDeviceMemoryCacheForTests(): void {
  cachedTotalMemoryBytes = undefined;
  memoryLookupPromise = null;
}
