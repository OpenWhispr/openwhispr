import topics from "../../config/productHelpTopics.json";
import { getSettings, selectResolvedLLMConfig } from "../../stores/settingsStore";
import { projectHelpSettings } from "./helpContext";

// The in-app help is built in: answering a product question fetches nothing.
export type HelpTopic = keyof typeof topics;
export const HELP_TOPICS = Object.keys(topics) as HelpTopic[];
export interface HelpArticle {
  title: string;
  path: string;
  text: string;
  excerpt?: boolean;
}
export interface HelpResult {
  articles: HelpArticle[];
}
export interface HelpBasics {
  platform: string;
  version: string;
  microphonePermission: string;
  accessibilityPermission: string;
  systemAudioPermission?: string;
}

export function lookupHelp(topic: HelpTopic): HelpResult {
  const article = topics[topic];
  return { articles: [{ title: topic, path: article.path, text: article.text }] };
}

/** Explicit projection, never spread settings: provider URLs, keys, notes and paths stay private. */
export interface HelpContext {
  topic: HelpTopic;
  platform: string;
  appVersion: string;
  readAt: string;
  values: Record<string, string | boolean | null>;
  note: string;
}

export async function getHelpContext(topic: HelpTopic): Promise<HelpContext> {
  const basics = await window.electronAPI.productHelpBasics();
  const state = getSettings();
  const values = projectHelpSettings(
    topic,
    state as unknown as Record<string, unknown>,
    basics,
    selectResolvedLLMConfig(state, "chatIntelligence")
  );
  if (topic === "assistant" || topic === "models") {
    values.voiceAssistantMode = selectResolvedLLMConfig(state, "dictationAgent").mode;
    values.cleanupMode = selectResolvedLLMConfig(state, "dictationCleanup").mode;
  }
  return {
    topic,
    platform: basics.platform,
    appVersion: basics.version,
    readAt: new Date().toISOString(),
    values,
    note: "Read-only current saved configuration and known permission state, not a device test. appVersion is the LocalWhispr app version, not the OS version. For activationMode, push means Hold and tap means Tap. Activation mode does not determine local or cloud processing. Missing values are unknown.",
  };
}

export const HELP_TOOL_NAMES = ["search_localwhispr_help", "get_localwhispr_context"];

/** Minimal durable evidence. Full articles and current settings belong only to this model turn. */
export function productHelpMetadata(
  name: string,
  data: unknown
): Record<string, unknown> | undefined {
  if (!HELP_TOOL_NAMES.includes(name)) return undefined;
  const value = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  if (name === "get_localwhispr_context")
    return {
      kind: "product-help",
      sources: [],
      settingsRead: true,
      readAt: typeof value.readAt === "string" ? value.readAt : null,
    };
  const allowedPaths = new Set(Object.values(topics).map((topic) => topic.path));
  const sources = (Array.isArray(value.articles) ? value.articles : [])
    .slice(0, 8)
    .flatMap((article) => {
      if (!article?.text || !allowedPaths.has(article.path)) return [];
      return [{ title: article.title, path: article.path }];
    });
  return { kind: "product-help", sources, readAt: null };
}
