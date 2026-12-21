import * as FileSystem from 'expo-file-system/legacy';

// A meeting records 16 kHz mono PCM16.
const RECORDING_BYTES_PER_MINUTE = 16_000 * 2 * 60;
const MB = 1024 * 1024;
/** Under this a recording would stop within minutes, so the meeting isn't started. */
export const MIN_FREE_BYTES = 20 * MB;
/** Under this (about an hour of recording) the meeting starts with a warning. */
export const LOW_FREE_BYTES = 150 * MB;

export type MeetingStorage =
  | { level: 'ok' }
  /** `minutes` of recording fit before the phone is down to MIN_FREE_BYTES. */
  | { level: 'low'; minutes: number }
  | { level: 'full' };

export function classifyMeetingStorage(freeBytes: number): MeetingStorage {
  if (!Number.isFinite(freeBytes) || freeBytes >= LOW_FREE_BYTES) return { level: 'ok' };
  if (freeBytes < MIN_FREE_BYTES) return { level: 'full' };
  return {
    level: 'low',
    minutes: Math.floor((freeBytes - MIN_FREE_BYTES) / RECORDING_BYTES_PER_MINUTE),
  };
}

/** Whether the phone has room for a meeting's recording. A failed read never blocks a meeting. */
export async function checkMeetingStorage(): Promise<MeetingStorage> {
  try {
    return classifyMeetingStorage(await FileSystem.getFreeDiskStorageAsync());
  } catch {
    return { level: 'ok' };
  }
}
