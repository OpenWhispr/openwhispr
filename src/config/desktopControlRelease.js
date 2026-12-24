// Single-switch release gate for desktop computer control (UI modes, Guide
// overlay, instant commands, desktop_action, open_desktop_target, routines,
// Windows calibration/warnings, and Gemini Live desktop sessions).
//
// Static-at-boot invariant:
// DESKTOP_CONTROL_RELEASE_ENABLED is a compile/boot-time constant with no
// runtime config, env var, remote flag, IPC setter, or UI toggle. In
// production, the gate cannot change mid-session while an execution, live
// session, or approval is active; re-enabling or disabling requires shipping a
// build and restarting the app. Any future dynamic runtime flag MUST trigger
// fail-safe teardown (controller.resetSession / enforceActivePolicyOrReset)
// and leave emergency-stop, abort-execution, cancel-approval, and clear-guide
// cleanup paths open.
//
// Flip DESKTOP_CONTROL_RELEASE_ENABLED to true to re-enable the full surface.
export const DESKTOP_CONTROL_RELEASE_ENABLED = false;

let testOverride = null;

export function isDesktopControlReleaseEnabled() {
  return testOverride ?? DESKTOP_CONTROL_RELEASE_ENABLED;
}

export function setDesktopControlReleaseOverrideForTests(enabled) {
  testOverride = typeof enabled === "boolean" ? enabled : null;
}
