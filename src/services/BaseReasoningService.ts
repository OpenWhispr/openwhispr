import { getCleanupSystemPrompt } from "../config/prompts";
import { getSettings } from "../stores/settingsStore";
import { resolveCleanupLanguage, type ChineseScriptTarget } from "../utils/chineseScript";
import type { EnglishVariantTarget } from "../utils/englishSpelling";
import { dictionaryWordKey, getLlmDictionaryWords } from "../utils/snippets";
import type { InferenceScope } from "../config/inferenceScopes";
import type { DictationToneStyle } from "../config/toneStyle";
import type { ScreenContextImage } from "../types/electron";

export interface ReasoningConfig {
  maxTokens?: number;
  temperature?: number;
  contextSize?: number;
  /** Local models: how long to wait for another model's answer before giving up. */
  busyWaitMs?: number;
  systemPrompt?: string;
  /** Request-local cleanup template, without changing cleanup wrapping/sampling/purpose. */
  cleanupPrompt?: string;
  lanUrl?: string;
  baseUrl?: string;
  customApiKey?: string;
  provider?: string;
  disableThinking?: boolean;
  reasoningEffort?: string;
  /** Screenshot attached to voice-agent requests when screen context is on. */
  screenContext?: ScreenContextImage;
  /** Dictation cleanup only: the Tone & Style tone for the app being dictated into. */
  toneStyle?: DictationToneStyle | null;
  /** Suffix-free prompt used when a screenshot-carrying request is retried text-only. */
  textOnlySystemPrompt?: string;
  language?: string;
  cleanupScript?: ChineseScriptTarget;
  cleanupEnglishVariant?: EnglishVariantTarget;
  requireCompleteOutput?: boolean;
  /** The reply may quote the user's own <think> tags, so strip only a block it opens with. */
  keepQuotedThinking?: boolean;
  /** Bundled local server only; callers must validate the decoded response. */
  responseFormat?: { type: "json_object"; schema: Record<string, unknown> };
  /**
   * Local models only: when the prompt leaves less than `maxTokens` of room and
   * the reply fills what is left, fail as CONTEXT_TOO_LARGE instead of
   * returning a reply the context window clipped. With `requireCompleteOutput`,
   * it still lets the allowance shrink to fit, where that flag alone refuses.
   */
  refuseClippedByWindow?: boolean;
  /**
   * Tags the request so a cancel can abort it: `cancelLocalReasoning` for local
   * models, `cancelRequest` (ai/requestCancellation) for the renderer's HTTP routes.
   */
  requestId?: string;
  /** OpenWhispr Cloud only: how long to wait, instead of the purpose's own deadline. */
  timeoutSeconds?: number;
  requiresAgent?: boolean;
  /** Extra spelling hints for this request only (e.g. spoken snippet triggers already in rawText). */
  extraDictionaryWords?: string[];
  inferenceScope?: InferenceScope;
}

export abstract class BaseReasoningService {
  protected isProcessing = false;

  protected getCustomDictionary(extraWords?: readonly string[]): string[] {
    const words = getLlmDictionaryWords(getSettings(), { includeTriggers: false });
    if (!extraWords?.length) return words;
    const seen = new Set(words.map(dictionaryWordKey));
    const additions = extraWords.filter((word) => {
      const key = dictionaryWordKey(word);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return additions.length > 0 ? [...words, ...additions] : words;
  }

  // Auto must remain auto here: zh-CN/zh-TW instructions make cleanup write its
  // entire response in Chinese before the transcription language is known. See #975.
  protected getPreferredLanguage(): string {
    return resolveCleanupLanguage(getSettings().preferredLanguage);
  }

  protected getUiLanguage(): string {
    return getSettings().uiLanguage || "en";
  }

  protected getSystemPrompt(agentName: string | null, config: ReasoningConfig): string {
    return getCleanupSystemPrompt(
      agentName,
      this.getCustomDictionary(config.extraDictionaryWords),
      config.language ?? this.getPreferredLanguage(),
      this.getUiLanguage(),
      config.toneStyle,
      config.cleanupScript,
      config.cleanupPrompt,
      config.cleanupEnglishVariant
    );
  }

  protected calculateMaxTokens(
    textLength: number,
    minTokens = 100,
    maxTokens = 2048,
    multiplier = 2
  ): number {
    return Math.max(minTokens, Math.min(textLength * multiplier, maxTokens));
  }

  abstract isAvailable(): Promise<boolean>;

  abstract processText(
    text: string,
    modelId: string,
    agentName?: string | null,
    config?: ReasoningConfig,
    onScriptHandled?: () => void
  ): Promise<string>;
}
