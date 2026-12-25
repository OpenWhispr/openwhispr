/** Filename for the silent audio clip used to open the iOS audio Share Sheet for pinning. */
export const SHARE_SHEET_PIN_FILENAME = 'OpenWhispr-Share-Setup.wav';

export function isShareSheetPinSetupFile(fileName: string | null | undefined): boolean {
  if (typeof fileName !== 'string') return false;
  const trimmed = fileName.trim();
  if (!trimmed) return false;
  const basename = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return basename.toLowerCase() === SHARE_SHEET_PIN_FILENAME.toLowerCase();
}
