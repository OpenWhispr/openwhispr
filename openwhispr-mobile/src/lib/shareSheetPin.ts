import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import { isShareSheetPinSetupFile, SHARE_SHEET_PIN_FILENAME } from '@/lib/shareSheetPinFile';

export { isShareSheetPinSetupFile, SHARE_SHEET_PIN_FILENAME };

// Valid 10 ms silent PCM WAV (8 kHz, 16-bit mono, 44-byte RIFF/WAVE header + 160 zero bytes).
// Conforms to com.microsoft.waveform-audio -> public.audio so OpenWhisprShare activates.
const SILENT_WAV_BASE64 =
  'UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/**
 * Opens the native iOS Share Sheet with a tiny silent WAV file so users can pin OpenWhispr
 * to Favorites (`More (…) → Edit → + OpenWhispr`) without leaving the app.
 * Returns `true` when the sheet was presented, or `false` when unavailable on this platform.
 */
export async function openPinToShareSheet(): Promise<boolean> {
  if (Platform.OS !== 'ios') return false;

  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) {
    throw new Error('Cache directory unavailable');
  }

  if (!(await Sharing.isAvailableAsync())) {
    return false;
  }

  const normalizedDir = cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`;
  const uri = `${normalizedDir}${SHARE_SHEET_PIN_FILENAME}`;

  try {
    await FileSystem.writeAsStringAsync(uri, SILENT_WAV_BASE64, {
      encoding: FileSystem.EncodingType.Base64,
    });
    await Sharing.shareAsync(uri, {
      UTI: 'com.microsoft.waveform-audio',
      mimeType: 'audio/wav',
    });
    return true;
  } finally {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
  }
}
