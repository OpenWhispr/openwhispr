import i18n from "../i18n";
import {
  describeEngine,
  describeOs,
  type FeedbackDiagnostics,
  type FeedbackKind,
} from "../lib/support";
import { getUsageState } from "../lib/usageStore";
import { selectResolvedLLMConfig, useSettingsStore } from "../stores/settingsStore";
import { blobToBase64 } from "../utils/blobToBase64";
import { cloudPost } from "./cloudApi";

// The API refuses a screenshot above this; downscaling keeps a normal one far below it.
const SCREENSHOT_MAX_BASE64 = 1_400_000;
const SCREENSHOT_MAX_SIDE = 1600;

export class ScreenshotError extends Error {
  constructor(readonly reason: "unreadable" | "tooLarge") {
    super(`Screenshot ${reason}`);
  }
}

export async function collectFeedbackDiagnostics(): Promise<FeedbackDiagnostics> {
  const settings = useSettingsStore.getState();
  const usage = getUsageState();
  const version = await window.electronAPI?.getAppVersion?.().catch(() => null);
  const local = settings.transcriptionMode === "local";
  const localModel =
    settings.localTranscriptionProvider === "nvidia"
      ? settings.parakeetModel
      : settings.localTranscriptionProvider === "cohere"
        ? settings.cohereModel
        : settings.whisperModel;
  return {
    appVersion: version?.version,
    os: window.electronAPI?.getSystemInfo
      ? describeOs(window.electronAPI.getSystemInfo())
      : undefined,
    locale: i18n.language,
    transcription: describeEngine({
      mode: settings.transcriptionMode,
      provider: local ? settings.localTranscriptionProvider : settings.cloudTranscriptionProvider,
      model: local ? localModel : settings.cloudTranscriptionModel,
    }),
    cleanup: settings.useCleanupModel
      ? describeEngine(selectResolvedLLMConfig(settings, "dictationCleanup"))
      : "off",
    plan:
      usage.status === "success"
        ? `${usage.data.plan}${usage.data.isTrial ? " (trial)" : ""}`
        : undefined,
  };
}

/** Base64 JPEG, downscaled so a full-resolution screenshot fits the request body. */
export async function encodeScreenshot(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file).catch((): never => {
    throw new ScreenshotError("unreadable");
  });
  try {
    const scale = Math.min(1, SCREENSHOT_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.round(bitmap.width * scale),
      Math.round(bitmap.height * scale)
    );
    const context = canvas.getContext("2d");
    if (!context) throw new ScreenshotError("unreadable");
    // JPEG has no alpha; a transparent window shadow would otherwise turn black.
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const content = await blobToBase64(
      await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 })
    );
    if (content.length > SCREENSHOT_MAX_BASE64) throw new ScreenshotError("tooLarge");
    return content;
  } finally {
    bitmap.close();
  }
}

export function sendFeedback(feedback: {
  kind: FeedbackKind;
  message: string;
  diagnostics?: FeedbackDiagnostics;
  /** Base64 JPEGs from encodeScreenshot. */
  screenshots: string[];
}): Promise<unknown> {
  return cloudPost("/api/feedback", feedback);
}
