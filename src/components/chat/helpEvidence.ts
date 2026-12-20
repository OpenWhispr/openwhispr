import topics from "../../config/productHelpTopics.json";
import { HELP_TOOL_NAMES } from "../../services/help/helpToolNames";
import type { ToolCallInfo } from "./types";

export interface HelpSource {
  title: string;
  path: string;
}

export interface HelpEvidenceData {
  sources: HelpSource[];
}

const topicByPath = new Map(Object.entries(topics).map(([topic, entry]) => [entry.path, topic]));
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Only app-owned help metadata names sources. Never parse model prose. */
export function extractHelpEvidence(toolCalls?: ToolCallInfo[]): HelpEvidenceData | null {
  const calls = toolCalls?.filter(
    (item): item is ToolCallInfo & { metadata: Record<string, unknown> } =>
      item.status === "completed" &&
      record(item.metadata) &&
      HELP_TOOL_NAMES.includes(item.name) &&
      item.metadata.kind === "product-help"
  );
  if (!calls?.length) return null;
  const sources: HelpSource[] = [];
  const seen = new Set<string>();
  for (const item of calls
    .flatMap((call) => (Array.isArray(call.metadata.sources) ? call.metadata.sources : []))
    .slice(-32)) {
    if (!record(item) || typeof item.path !== "string") continue;
    const topic = topicByPath.get(item.path);
    if (!topic || seen.has(item.path)) continue;
    seen.add(item.path);
    sources.push({ title: topic, path: item.path });
  }
  return sources.length ? { sources } : null;
}
