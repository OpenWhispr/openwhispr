import { getCachedPlatform } from "../utils/platform";

// The recording error for a microphone that failed to open, or null when the
// failure wasn't the microphone's. The pill translates the title by `code` and
// the description by `messageKey`.
export function describeMicStartError(error, platform = getCachedPlatform()) {
  switch (error?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return {
        code: "MIC_PERMISSION_DENIED",
        messageKey: "hooks.audioRecording.errorDescriptions.micPermissionDenied",
      };
    case "NotFoundError":
    case "DevicesNotFoundError":
      return {
        code: "MIC_NOT_FOUND",
        messageKey: "hooks.audioRecording.errorDescriptions.micNotFound",
      };
    case "NotReadableError":
    case "TrackStartError":
      // Chromium uses the same exception name for busy devices and audio service failures.
      if (
        error.message !== "Device in use" &&
        error.message !== "Audio capture device already in use"
      ) {
        return {
          code: "MIC_UNAVAILABLE",
          messageKey: "hooks.audioRecording.noAudio.description",
        };
      }
      return {
        code: "MIC_IN_USE",
        messageKey:
          platform === "win32"
            ? "hooks.audioRecording.errorDescriptions.micInUseWindows"
            : "hooks.audioRecording.errorDescriptions.micInUse",
      };
    case "MicUnusableError":
      return {
        code: "MIC_MUTED",
        messageKey: "hooks.audioRecording.errorDescriptions.micMuted",
      };
    default:
      return null;
  }
}
