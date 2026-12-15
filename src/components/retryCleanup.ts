import type { TranscriptionItem } from "../types/electron";
import { captureInferenceOwner } from "../stores/enterpriseIdentityStore";
import { getSettings, getEffectiveCleanupModel } from "../stores/settingsStore";
import { getAgentName } from "../utils/agentName";
import { sarvamTranscriptLanguage } from "../utils/sarvam";
import { hasTextContent } from "../helpers/translationChain";
import {
  applyChineseScript,
  applyChineseScriptAfterCleanup,
  getCleanupLanguageContext,
  resolveChineseScriptTarget,
} from "../utils/chineseScript";

// Old fallback rows have no marker. Offer a manual retry for unchanged raw
// text, but only show a failure notice when dictation recorded one.
export function canRetryCleanup(item: TranscriptionItem) {
  return (
    item.status === "completed" &&
    !item.deleted_at &&
    item.route_kind !== "translation" &&
    !!item.raw_text?.trim() &&
    (item.error_code === "CLEANUP_FAILED" || item.text === item.raw_text)
  );
}

export async function retrySavedCleanup(item: TranscriptionItem) {
  const sameOwner = captureInferenceOwner("dictationCleanup");
  const row = await window.electronAPI.getTranscriptionById(item.id);
  if (
    !row ||
    !canRetryCleanup(row) ||
    !row.raw_text ||
    row.client_transcription_id !== item.client_transcription_id ||
    row.text !== item.text ||
    row.raw_text !== item.raw_text ||
    row.error_code !== item.error_code
  )
    return;

  const { default: ReasoningService } = await import("../services/ReasoningService");
  const settings = getSettings();
  if (!sameOwner() || !settings.useCleanupModel) return;
  const source = settings.preferredLanguage || "auto";
  const language = sarvamTranscriptLanguage(row.provider, settings.sarvamMode, source) ?? source;
  const preference = settings.chineseScriptPreference;
  let scriptHandled = false;
  const text = await ReasoningService.processText(
    row.raw_text,
    getEffectiveCleanupModel(),
    getAgentName(),
    {
      ...getCleanupLanguageContext(language, preference),
      disableThinking: settings.cleanupDisableThinking,
      reasoningEffort: settings.cleanupReasoningEffort,
      requireCompleteOutput: true,
    },
    () => {
      scriptHandled = true;
    }
  );
  if (!sameOwner() || !hasTextContent(text)) return;
  const target = resolveChineseScriptTarget(language, preference, text);
  const finalText = scriptHandled
    ? await applyChineseScriptAfterCleanup(text, target)
    : await applyChineseScript(text, target);
  if (!sameOwner() || !hasTextContent(finalText)) return;

  const updated = await window.electronAPI.updateTranscriptionText(
    row.id,
    finalText,
    row.raw_text,
    {
      text: row.text,
      client_transcription_id: row.client_transcription_id,
      error_code: row.error_code,
    }
  );
  return sameOwner() && updated.success ? updated.transcription : undefined;
}
