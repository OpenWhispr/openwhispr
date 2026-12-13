import { cloudAccessFor, workflowSelection } from '@/lib/aiWorkflows';
import { getDictationAgentName } from '@/lib/dictationAgent';
import { capDictionaryForLocalGguf, isLocalCleanupOptionKey } from '@/lib/localCleanupCatalog';
import type { InferenceRoute, InferenceSelection } from '@/lib/mobileProviders';
import { splitLlmDictionary } from '@/lib/snippets';
import { buildTunedCleanupPrompt } from '@/services/reasoning/buildProviderPrompt';
import {
  LocalCleanupModelService,
  resolveLocalCleanupChoice,
} from '@/services/reasoning/LocalCleanupModelService';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import type { KeyboardTone, ReasoningRequest } from '@/types';

type CleanupContext = 'keyboard' | 'recording' | 'notes' | 'meeting';

export interface PrewarmLocalCleanupOptions {
  cleanupRoute?: ReasoningRequest['inferenceRoute'];
  context?: CleanupContext;
  includeSnippetTriggers?: boolean;
  tone?: KeyboardTone;
}

export async function prewarmLocalCleanup(
  options: PrewarmLocalCleanupOptions = {},
): Promise<boolean> {
  if (!LocalCleanupModelService.isAvailable()) return false;

  const cfg = useConfigStore.getState().config;
  if (!(cfg?.cleanupEnabled ?? true)) return false;

  const activeMode = useProcessingModeStore.getState().activeMode;
  let effectiveRoute: InferenceRoute | InferenceSelection;
  if (options.cleanupRoute) {
    effectiveRoute = options.cleanupRoute;
  } else {
    const { useAuthStore } =
      require('@/store/useAuthStore') as typeof import('@/store/useAuthStore');
    effectiveRoute = workflowSelection(
      cfg,
      'cleanup',
      activeMode,
      cloudAccessFor(useAuthStore.getState().user),
    );
  }
  if (effectiveRoute.mode !== 'local') return false;

  const pickedCleanupModel = isLocalCleanupOptionKey(effectiveRoute.modelId)
    ? effectiveRoute.modelId
    : undefined;
  const { choice } = await resolveLocalCleanupChoice(pickedCleanupModel);
  if (choice.engine !== 'openwhispr-gguf') return false;

  const { buildDictationHintTiers } =
    require('@/lib/dictationHints') as typeof import('@/lib/dictationHints');
  const { getActiveCustomCleanupPrompt } =
    require('@/store/useCustomPromptsStore') as typeof import('@/store/useCustomPromptsStore');

  const isDictation = options.context === 'keyboard' || options.context === 'recording';
  // As cleanupTranscript sends it, or a custom prompt's prewarm would carry a language line the
  // real request doesn't.
  const preferred = cfg?.preferredLanguage;
  const lang = preferred && preferred !== 'auto' ? preferred : undefined;
  const hintTiers = buildDictationHintTiers(options.includeSnippetTriggers ?? isDictation);
  const { personal, shared } = capDictionaryForLocalGguf(splitLlmDictionary(hintTiers));
  const agentName = isDictation
    ? getDictationAgentName(cfg ?? { defaultMode: activeMode })
    : undefined;

  const { systemPrompt } = buildTunedCleanupPrompt({
    text: '',
    language: lang,
    locale: lang,
    tone: options.tone,
    agentName,
    customPrompt: getActiveCustomCleanupPrompt(),
    customDictionary: personal.length > 0 ? personal : undefined,
    ...(shared.length > 0 ? { sharedDictionary: shared } : {}),
  });

  return LocalCleanupModelService.prewarm(choice.modelId, systemPrompt);
}
