// The reason main saves when Windows refuses to start a GPU pack's binary
// (describeLaunchError in whisperGpuFailureReason.js). Node names a launch
// error libuv can't map, such as a binary Smart App Control or an App Control
// policy blocks, UNKNOWN, and an access-denied refusal EPERM (#3511).
const BLOCKED_LAUNCH_REASON = /^could not launch \((?:UNKNOWN|EPERM)\)$/;

export function isGpuLaunchBlockedByWindows(
  reason: string | null | undefined,
  platform: string
): boolean {
  return platform === "win32" && !!reason && BLOCKED_LAUNCH_REASON.test(reason);
}
