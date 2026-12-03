import { AndroidDictation } from '../../../modules/android-dictation/src';

/**
 * What this phone remembers about onboarding, kept on the device like iOS and desktop.
 *
 * - `android-onboarding-done` (localStorage) routes the app; it is never backed up, so a new
 *   phone or a reinstall always runs sign-in and the permission steps.
 * - The "has seen the tour" hint is a SharedPreferences value, which Auto Backup restores on a
 *   reinstall or a new phone (decision F2). After sign-in it only skips the pitch, How it works
 *   and the practices. No hint (backup off, not run yet, older build) means the tour.
 */
const DONE_KEY = 'android-onboarding-done';

/**
 * This phone finished onboarding. Unreadable storage counts as not done: this only decides
 * whether to record the backed-up hint, and a wrong yes would skip the tour on every reinstall.
 */
export function onboardingDone(): boolean {
  try {
    return localStorage.getItem(DONE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** This phone, or the backup it was restored from, finished onboarding before. */
export function hasSeenTour(): boolean {
  try {
    return AndroidDictation?.hasSeenOnboardingTour?.() === true;
  } catch {
    return false;
  }
}

/** Remembers the tour in Auto Backup: when onboarding finishes, and on launch for older phones. */
export function rememberTourSeen(): void {
  try {
    AndroidDictation?.setOnboardingTourSeen?.();
  } catch {
    // Only costs the tour after a reinstall.
  }
}
