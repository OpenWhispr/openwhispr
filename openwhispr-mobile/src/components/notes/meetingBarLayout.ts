import { PixelRatio } from 'react-native';

// Kept apart from MeetingInProgressBar so the note editor can place its own capsule around the
// bar without importing the meeting session.

/** Whether the meeting bar shows: a meeting is open, someone is signed in, and the screen isn't
 * the meeting itself or the keyboard handoff takeover. */
export function isMeetingBarShown(input: {
  meetingOpen: boolean;
  signedIn: boolean;
  handoffActive: boolean;
  onMeetingScreen: boolean;
}): boolean {
  return input.meetingOpen && input.signedIn && !input.handoffActive && !input.onMeetingScreen;
}

/**
 * How far above the meeting bar another capsule at the same height must sit to clear it: the
 * bar's height, which grows with the text size, plus a gap.
 */
export function meetingBarStackOffset(): number {
  return Math.ceil(44 * PixelRatio.getFontScale()) + 8;
}
