// The reason main saves when Windows refuses to start a GPU pack's binary or
// blocks loading one of its unsigned DLLs (describeLaunchError /
// describeExitCode in whisperGpuFailureReason.js).
// Node reports an unmapped CreateProcess failure such as Smart App Control or
// an App Control policy as UNKNOWN, ERROR_ACCESS_DENIED as EPERM, and
// ERROR_CANT_ACCESS_FILE / ERROR_ELEVATION_REQUIRED as EACCES (#3511).
// When the exe launches but Code Integrity blocks one of its DLLs, the child
// exits with STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION (0xC0E90002) or
// STATUS_INVALID_IMAGE_HASH (0xC0000428) (#3822).
const BLOCKED_LAUNCH_REASON =
  /^(?:could not launch \((?:UNKNOWN|EPERM|EACCES)\)|exit code 0x(?:C0E90002|C0000428))$/i;

export function isGpuLaunchBlockedByWindows(
  reason: string | null | undefined,
  platform: string
): boolean {
  return platform === "win32" && !!reason && BLOCKED_LAUNCH_REASON.test(reason);
}
