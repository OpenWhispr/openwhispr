import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

// expo-audio names every recording `recording-<UUID>` in its own folder under Caches. Each
// caller copies what it keeps and deletes the file, so one still there a day later was left by
// a killed app.
const RECORDER_DIRECTORY = Platform.OS === 'android' ? 'Audio/' : 'ExpoAudio/';
const RECORDER_FILE = /^recording-[0-9a-f-]{36}\.[a-z0-9]+$/i;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes recorder files a killed app left in Caches, where they would otherwise stay until the
 * system purges them. Returns how many it deleted. Never throws.
 */
export async function sweepStaleRecorderFiles(nowMs: number = Date.now()): Promise<number> {
  if (!FileSystem.cacheDirectory) return 0;
  const directory = `${FileSystem.cacheDirectory}${RECORDER_DIRECTORY}`;
  let deleted = 0;
  try {
    const names = await FileSystem.readDirectoryAsync(directory);
    for (const name of names) {
      if (!RECORDER_FILE.test(name)) continue;
      const uri = `${directory}${name}`;
      try {
        const info = await FileSystem.getInfoAsync(uri);
        // modificationTime is in seconds.
        if (!info.exists || typeof info.modificationTime !== 'number') continue;
        if (nowMs - info.modificationTime * 1000 < STALE_AFTER_MS) continue;
        await FileSystem.deleteAsync(uri, { idempotent: true });
        deleted += 1;
      } catch {
        // One unreadable file never stops the rest.
      }
    }
  } catch {
    // No recording was ever made, or the folder can't be listed; the system still purges
    // Caches under storage pressure.
  }
  return deleted;
}
