/** Returns true when all required OS permissions are granted. */
export function areRequiredPermissionsMet(micGranted: boolean): boolean {
  if (!micGranted) return false;

  // Accessibility is no longer required — falls back to clipboard-only mode.
  // Previously hard-blocked onboarding with stale TCC entries (#394).
  return true;
}

/** Set when the user proceeds past macOS Accessibility without granting. Skips the startup prompt and enables clipboard-only paste. */
export const ACCESSIBILITY_SKIPPED_KEY = "accessibilitySkipped";

export function isAccessibilitySkipped(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(ACCESSIBILITY_SKIPPED_KEY) === "true";
}

const PASTE_PERMISSION_NOTICE_DISMISSED_KEY = "pastePermissionNoticeDismissed";

export function isPastePermissionNoticeDismissed(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(PASTE_PERMISSION_NOTICE_DISMISSED_KEY) === "true";
}

export function dismissPastePermissionNotice(): void {
  window.localStorage.setItem(PASTE_PERMISSION_NOTICE_DISMISSED_KEY, "true");
}

export function markAccessibilitySkipped(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ACCESSIBILITY_SKIPPED_KEY, "true");
  } catch {
    // ignore storage errors
  }
}

export function clearAccessibilitySkipped(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(ACCESSIBILITY_SKIPPED_KEY);
    window.localStorage.removeItem(PASTE_PERMISSION_NOTICE_DISMISSED_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function reconcileAccessibilitySkippedOnContinue({
  platform,
  accessibilityChecked,
  accessibilityPermissionGranted,
  checkAccessibilityPermission,
  setAccessibilityPermissionGranted,
}: {
  platform: string;
  accessibilityChecked: boolean;
  accessibilityPermissionGranted: boolean;
  checkAccessibilityPermission?: (silent?: boolean) => Promise<boolean>;
  setAccessibilityPermissionGranted?: (granted: boolean) => void;
}): Promise<void> {
  if (platform !== "darwin") return;

  let granted = accessibilityPermissionGranted;
  if (!accessibilityChecked && checkAccessibilityPermission) {
    try {
      const liveGranted = await checkAccessibilityPermission(true);
      if (typeof liveGranted === "boolean") {
        granted = liveGranted;
        setAccessibilityPermissionGranted?.(liveGranted);
      }
    } catch {
      // Fall back to the cached permission state if the live check fails.
    }
  }

  if (granted) {
    clearAccessibilitySkipped();
  } else {
    markAccessibilitySkipped();
  }
}

/** Screen Context is offered in onboarding on macOS (TCC) and Windows (opt-in); Linux Wayland capture is unsupported. */
export function supportsOnboardingScreenContext(platform: string): boolean {
  return platform === "darwin" || platform === "win32";
}
