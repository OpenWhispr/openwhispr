// The reason main saves when Windows refuses to start a GPU pack's binary
// (describeLaunchError / describeExitCode in whisperGpuFailureReason.js).
// Node reports an unmapped CreateProcess failure such as Smart App Control or
// an App Control policy as UNKNOWN, ERROR_ACCESS_DENIED as EPERM, and
// ERROR_CANT_ACCESS_FILE / ERROR_ELEVATION_REQUIRED as EACCES (#3511).
const BLOCKED_LAUNCH_REASON = /^could not launch \((?:UNKNOWN|EPERM|EACCES)\)$/;

export function isGpuLaunchBlockedByWindows(
  reason: string | null | undefined,
  platform: string
): boolean {
  return platform === "win32" && !!reason && BLOCKED_LAUNCH_REASON.test(reason);
}
