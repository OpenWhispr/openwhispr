import { TFunction } from "i18next";
import { describeProviderError } from "./describeProviderError";

type RecordingError = {
  code?: string | number;
  title: string;
  description?: string;
  messageKey?: string;
  messageParams?: Record<string, string | number | boolean>;
  surface?: string;
  selectionEditFatal?: boolean;
  /** A refusal at the weekly Cloud limit whose recording History kept for a retry. */
  recordingKept?: boolean;
  /** Toast variant; defaults to destructive for genuine failures. */
  variant?: "default" | "destructive";
};

// Codes from describeMicStartError.
const MIC_ERROR_TITLE_KEYS: Record<string, string> = {
  MIC_PERMISSION_DENIED: "hooks.audioRecording.errorTitles.micPermissionDenied",
  MIC_NOT_FOUND: "hooks.audioRecording.errorTitles.micNotFound",
  MIC_IN_USE: "hooks.audioRecording.errorTitles.micInUse",
  MIC_UNAVAILABLE: "hooks.permissions.titles.microphoneUnavailable",
  MIC_MUTED: "hooks.audioRecording.errorTitles.micMuted",
};

export function getRecordingErrorTitle(error: RecordingError, t: TFunction): string {
  if (error.code && MIC_ERROR_TITLE_KEYS[error.code]) return t(MIC_ERROR_TITLE_KEYS[error.code]);
  if (error.code === "ACCESSIBILITY_PERMISSION_REQUIRED") {
    return t("hooks.audioRecording.pastePermission.title");
  }
  if (error.code === "PASTE_FAILED") return t("hooks.audioRecording.pasteFailed.title");
  if (error.selectionEditFatal) {
    return t("hooks.audioRecording.selectionEditing.notAppliedTitle");
  }
  if (error.code === "NETWORK_ERROR") return t(error.title);
  if (error.code === "AUTH_EXPIRED" || error.code === "AUTH_REQUIRED") {
    return t("hooks.audioRecording.errorTitles.sessionExpired");
  }
  if (error.code === "OFFLINE") return t("hooks.audioRecording.errorTitles.offline");
  if (error.code === "AGENT_REASONING_FAILED") {
    return t("hooks.audioRecording.errorTitles.agentUnavailable");
  }
  if (error.code === "SCREEN_CONTEXT_SKIPPED") {
    return t("hooks.audioRecording.errorTitles.screenContextSkipped");
  }
  if (error.code === "PROVIDER_RATE_LIMITED")
    return t("hooks.audioRecording.errorTitles.providerRateLimited");
  if (error.code === "OPENROUTER_OUT_OF_CREDITS")
    return t("hooks.audioRecording.errorTitles.outOfCredits");
  if (typeof error.code === "string" && error.code.startsWith("PROVIDER_")) {
    return t(
      error.surface === "llm" ? "providerErrors.titles.llm" : "providerErrors.titles.transcription"
    );
  }
  return error.title;
}

export function getRecordingErrorDescription(error: RecordingError, t: TFunction): string {
  if (error.code === "ACCESSIBILITY_PERMISSION_REQUIRED") {
    return t("hooks.audioRecording.pastePermission.description");
  }
  // Never the API's English refusal; a recording History kept can still be transcribed there.
  if (error.code === "LIMIT_REACHED") {
    return t(
      error.recordingKept
        ? "hooks.audioRecording.errorDescriptions.cloudLimitReachedSaved"
        : "controlPanel.limit.weeklyDescription"
    );
  }
  if (error.messageKey) return describeProviderError(error, t).description;
  return error.description ?? "";
}
