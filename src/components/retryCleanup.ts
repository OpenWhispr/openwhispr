import type { TranscriptionItem } from "../types/electron";
import { getAuthRequestContextSnapshot, subscribeAuthBoundary } from "../lib/authRequestContext";
import {
  cancelRequest,
  isRequestCancelled,
  trackRequest,
} from "../services/ai/requestCancellation";
import { restoreSavedSnippetExpansions } from "../utils/snippets";
import { captureInferenceOwner } from "../stores/enterpriseIdentityStore";
import {
  getSettings,
  getEffectiveCleanupModel,
  selectResolvedLLMConfig,
} from "../stores/settingsStore";
import { getAgentName } from "../utils/agentName";
import { hasTextContent } from "../helpers/translationChain";
import { resolveCleanupTemperature } from "../helpers/dictationRouting";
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
  // The inference owner alone can stay valid across personal accounts. Start
  // listening before the first await and never revive a cancelled retry.
  const requestId = crypto.randomUUID();
  const release = trackRequest(requestId);
  const unsubscribe = subscribeAuthBoundary(() => cancelRequest(requestId));
  try {
    return await runCleanup(item, requestId);
  } finally {
    unsubscribe();
    release();
  }
}

async function runCleanup(item: TranscriptionItem, requestId: string) {
  const sameRoute = captureInferenceOwner("dictationCleanup");
  const sameOwner = () => !isRequestCancelled(requestId) && sameRoute();
  const { observedGeneration, sessionUserId, offlineAccount } = getAuthRequestContextSnapshot();
  const accountId = sessionUserId ?? offlineAccount?.userId;
  const [guard, row] = await Promise.all([
    window.electronAPI.getNoteWriteGuard?.(),
    window.electronAPI.getTranscriptionById(item.id),
  ]);
  if (
    !guard ||
    !sameOwner() ||
    (observedGeneration !== null && observedGeneration !== guard.authGeneration) ||
    (accountId && accountId !== guard.accountId) ||
    !row ||
    (guard.accountId && row.account_id && guard.accountId !== row.account_id) ||
    !canRetryCleanup(row) ||
    !row.raw_text ||
    row.client_transcription_id !== item.client_transcription_id ||
    row.text !== item.text ||
    row.raw_text !== item.raw_text ||
    row.error_code !== item.error_code
  )
    return;

  const { default: ReasoningService } = await import("../services/ReasoningService");
  // Main may already have switched credentials while the import was pending,
  // before the renderer receives its account change event.
  const current = await window.electronAPI.getNoteWriteGuard?.();
  if (
    !current ||
    current.accountId !== guard.accountId ||
    current.authGeneration !== guard.authGeneration
  )
    return;
  const settings = getSettings();
  if (!sameOwner() || !settings.useCleanupModel) return;
  // History stores neither the original language nor the Sarvam mode. Today's
  // selection could translate the recording or convert Japanese kanji.
  const preference =
    settings.preferredLanguage === "auto"
      ? settings.chineseScriptPreference
      : resolveChineseScriptTarget(settings.preferredLanguage, null);
  const context = getCleanupLanguageContext("auto", preference);
  let scriptHandled = false;
  const text = await ReasoningService.processText(
    row.raw_text,
    getEffectiveCleanupModel(),
    getAgentName(),
    {
      ...context,
      disableThinking: settings.cleanupDisableThinking,
      reasoningEffort: settings.cleanupReasoningEffort,
      temperature: resolveCleanupTemperature(selectResolvedLLMConfig(settings, "dictationCleanup")),
      requestId,
      requireCompleteOutput: true,
    },
    () => {
      scriptHandled = true;
    }
  );
  if (!sameOwner() || !hasTextContent(text)) return;
  const target = resolveChineseScriptTarget("auto", preference, text);
  const scripted = scriptHandled
    ? await applyChineseScriptAfterCleanup(text, target)
    : await applyChineseScript(text, target);
  if (!sameOwner() || !hasTextContent(scripted)) return;
  let finalText = scripted;
  if (row.text !== row.raw_text) {
    // History doesn't store the script preference used before expansion.
    // Convert only the spoken words, never recorded values such as clipboard text.
    const spoken = row.raw_text.trim();
    const originals = new Set([spoken]);
    const hasHan = /\p{Script=Han}/u.test(spoken);
    if (hasHan) {
      originals.add(await applyChineseScript(spoken, "simplified"));
      originals.add(await applyChineseScript(spoken, "traditional"));
    }
    // A short trigger alone may not identify the language of the reply.
    const variants = new Map<string, string>();
    if (hasHan && context.cleanupScript) {
      for (const { trigger } of settings.snippets) {
        if (!/\p{Script=Han}/u.test(trigger)) continue;
        const converted = await applyChineseScript(trigger, context.cleanupScript);
        if (converted !== trigger) variants.set(trigger, converted);
      }
    }
    if (!sameOwner()) return;
    let restored: string | null = null;
    for (const original of originals) {
      const match = restoreSavedSnippetExpansions(
        original,
        row.text,
        scripted,
        settings.snippets,
        variants
      );
      if (match === null) continue;
      // Different matches can put punctuation inside a saved value. Never guess.
      if (restored !== null && restored !== match) return;
      restored = match;
    }
    if (!restored || !hasTextContent(restored)) return;
    finalText = restored;
  }

  const updated = await window.electronAPI.updateTranscriptionText(
    row.id,
    finalText,
    row.raw_text,
    {
      accountId: guard.accountId,
      authGeneration: guard.authGeneration,
      text: row.text,
      client_transcription_id: row.client_transcription_id,
      error_code: row.error_code,
    }
  );
  return sameOwner() && updated.success ? updated.transcription : undefined;
}
