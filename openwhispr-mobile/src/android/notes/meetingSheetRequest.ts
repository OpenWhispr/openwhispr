import { create } from 'zustand';
import { router } from 'expo-router';

/** Why the recorder sent the user back to the Record a meeting sheet (Figma R5·3, R5·4). */
export type MeetingStartNotice = 'mic' | 'failed';

type Request = {
  notice: MeetingStartNotice | null;
  folderId?: number;
  spaceId?: number;
  /** Bumps on every request, so the same notice twice still reopens the sheet. */
  id: number;
};

/**
 * The recorder never shows a setup page of its own (MeetingSetup is gone, Figma R5): when it
 * can't start, or was opened without the Record a meeting sheet, it asks the Notes screen to open
 * that sheet, with a notice saying why, and goes back to it.
 */
export const useMeetingSheetRequest = create<{ request: Request | null }>(() => ({
  request: null,
}));

let nextId = 1;

export function requestMeetingSheet(
  notice: MeetingStartNotice | null,
  place: { folderId?: number; spaceId?: number } = {},
) {
  useMeetingSheetRequest.setState({ request: { notice, ...place, id: nextId++ } });
  if (router.canGoBack()) router.back();
  else router.replace('/(tabs)/(notes)');
}

export function takeMeetingSheetRequest(): Request | null {
  const { request } = useMeetingSheetRequest.getState();
  if (request) useMeetingSheetRequest.setState({ request: null });
  return request;
}
