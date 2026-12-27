import type { InferenceMode } from "../types/electron";
import { joinTranscriptSegments } from "./transcriptJoiner.js";

export function supportsLiveTranscriptionPreview(
  mode: InferenceMode,
  selectedCloudModelStreams = false
): boolean {
  return (
    mode === "local" || mode === "openwhispr" || (mode === "providers" && selectedCloudModelStreams)
  );
}

export function buildLiveTranscriptionPreview(committedText = "", partialText = ""): string {
  // The preview runs ahead of the transcript itself, so it joins the same way:
  // Chinese turns stay unspaced while Latin words keep their space (#3196).
  return joinTranscriptSegments([committedText.trim(), partialText.trim()]);
}

/**
 * Assistant-routed recordings (in the dictation window, only the onboarding
 * demo's) answer elsewhere; the floating dictation preview must never appear
 * for them. Single owner of
 * that rule for both the local preview window (AudioManager's `display` flag)
 * and the BYOK streaming preview below.
 */
export function shouldDisplayDictationPreview(
  enabled: boolean,
  voiceAgentRequested: boolean
): boolean {
  return !!enabled && !voiceAgentRequested;
}

export function shouldShowStreamingPreview(
  enabled: boolean,
  cloudTranscriptionMode: string,
  voiceAgentRequested = false,
  supportsLivePartials = true
): boolean {
  if (!shouldDisplayDictationPreview(enabled, voiceAgentRequested)) {
    return false;
  }
  if (cloudTranscriptionMode === "byok") return true;
  return cloudTranscriptionMode === "openwhispr" && supportsLivePartials;
}

export function shouldShowByokStreamingPreview(
  enabled: boolean,
  cloudTranscriptionMode: string,
  voiceAgentRequested = false
): boolean {
  return (
    shouldDisplayDictationPreview(enabled, voiceAgentRequested) && cloudTranscriptionMode === "byok"
  );
}
