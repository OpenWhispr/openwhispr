import i18n from "../../i18n";
import {
  MAX_SNIPPET_TRIGGER_LENGTH,
  SNIPPET_VARIABLE_NAMES,
  dictionaryWordKey as normalizeTrigger,
  findTemplateVariables,
  resolveSnippetVariables,
  type Snippet,
} from "../../utils/snippets";
import { resolveSnippetRuntimeContext } from "../../utils/snippetRuntimeContext";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";
import { cleanWordList } from "./dictionaryTool";

export interface SnippetActions {
  getSnippets(): Snippet[];
  setSnippets(snippets: Snippet[]): void;
}

const quoteList = (triggers: string[]) => triggers.map((t) => `"${t}"`).join(", ");

const variableList = SNIPPET_VARIABLE_NAMES.map((name) => `{{${name}}}`).join(", ");

/**
 * Snippet bodies stay out of the system prompt: they can run to paragraphs
 * and are only needed when a command names or audits them. The trigger list
 * rides in the tool description so the model knows which snippets exist
 * without a call, while execute reads live snippets for mid-turn updates.
 */
export function createSnippetTool(
  source: Snippet[] | Pick<SnippetActions, "getSnippets">
): ToolDefinition {
  const readSnippets = () => (Array.isArray(source) ? source : source.getSnippets());
  const initialTriggers = quoteList(readSnippets().map((s) => s.trigger));

  return {
    name: "get_snippet",
    description: `Fetch one saved snippet by trigger (with ${variableList} filled in, plus raw "template" when dynamic), or omit trigger to list/search all saved snippets and their templates. Saved triggers: ${initialTriggers}.`,
    parameters: {
      type: "object",
      properties: {
        trigger: {
          type: "string",
          description:
            "Trigger phrase to expand. Omit when listing or searching all saved snippets.",
        },
        query: {
          type: "string",
          description:
            "Optional case-insensitive filter across triggers and templates when listing snippets",
        },
      },
      additionalProperties: false,
    },
    readOnly: true,

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const snippets = readSnippets();
      const requested = typeof args.trigger === "string" ? args.trigger.trim() : "";

      if (!requested) {
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        const query = normalizeTrigger(rawQuery);
        const filtered = query
          ? snippets.filter(
              (s) =>
                normalizeTrigger(s.trigger).includes(query) ||
                normalizeTrigger(s.replacement).includes(query)
            )
          : snippets;
        const data = JSON.stringify({
          totalCount: snippets.length,
          ...(rawQuery ? { query: rawQuery } : {}),
          snippets: filtered.map((s) => {
            const variables = [...findTemplateVariables(s.replacement)];
            return {
              trigger: s.trigger,
              replacement: s.replacement,
              ...(variables.length > 0 ? { variables } : {}),
            };
          }),
        });
        const displayText =
          snippets.length === 0
            ? "No saved snippets"
            : rawQuery
              ? `Found ${filtered.length} ${filtered.length === 1 ? "snippet" : "snippets"} matching "${rawQuery}"`
              : `Listed ${snippets.length} ${snippets.length === 1 ? "snippet" : "snippets"}`;
        return { success: true, data, displayText };
      }

      const triggerList = quoteList(snippets.map((s) => s.trigger));
      const wanted = normalizeTrigger(requested);
      const snippet = snippets.find((s) => normalizeTrigger(s.trigger) === wanted);
      if (!snippet) {
        return {
          success: false,
          data: null,
          displayText: `No snippet with trigger "${requested}". Saved triggers: ${triggerList}`,
        };
      }
      const context = await resolveSnippetRuntimeContext(
        findTemplateVariables(snippet.replacement),
        i18n.language
      );
      const text = resolveSnippetVariables(snippet.replacement, context);
      return {
        success: true,
        data:
          text === snippet.replacement
            ? { trigger: snippet.trigger, text }
            : { trigger: snippet.trigger, text, template: snippet.replacement },
        displayText: `Snippet "${snippet.trigger}"`,
      };
    },
  };
}

function parseSnippetInputs(values: unknown): Snippet[] {
  if (!Array.isArray(values)) return [];
  const byKey = new Map<string, Snippet>();
  for (const value of values) {
    const raw = value as Partial<Snippet> | null;
    const trigger = typeof raw?.trigger === "string" ? raw.trigger.trim() : "";
    const replacement = typeof raw?.replacement === "string" ? raw.replacement.trim() : "";
    if (trigger && trigger.length <= MAX_SNIPPET_TRIGGER_LENGTH && replacement) {
      byKey.set(normalizeTrigger(trigger), { trigger, replacement });
    }
  }
  return [...byKey.values()];
}

function parseSnippetRenames(values: unknown): Array<{ from: string; to: string }> {
  if (!Array.isArray(values)) return [];
  const renames: Array<{ from: string; to: string }> = [];
  for (const value of values) {
    const raw = value as { from?: unknown; to?: unknown } | null;
    const from = typeof raw?.from === "string" ? raw.from.trim() : "";
    const to = typeof raw?.to === "string" ? raw.to.trim() : "";
    if (from && to && from !== to && to.length <= MAX_SNIPPET_TRIGGER_LENGTH) {
      renames.push({ from, to });
    }
  }
  return renames;
}

export function createUpdateSnippetsTool(actions: SnippetActions): ToolDefinition {
  const emptyNote = actions.getSnippets().length === 0 ? " Currently 0 saved snippets." : "";
  return {
    name: "update_snippets",
    description: `Create, update/replace, rename, or delete the user's snippets. A snippet is a short spoken trigger phrase that expands into saved text during dictation. Adding a trigger that already exists replaces its saved text; pass rename to change a trigger phrase while keeping its saved text. Saved text may include ${variableList}, filled in each time the snippet is used.${emptyNote}`,
    parameters: {
      type: "object",
      properties: {
        add: {
          type: "array",
          description: "Snippets to create or replace",
          items: {
            type: "object",
            properties: {
              trigger: { type: "string", description: "Short spoken trigger phrase" },
              replacement: { type: "string", description: "Full text the trigger expands into" },
            },
            required: ["trigger", "replacement"],
            additionalProperties: false,
          },
        },
        rename: {
          type: "array",
          description:
            "Existing snippet triggers to rename while preserving their replacement text",
          items: {
            type: "object",
            properties: {
              from: { type: "string", description: "Existing trigger phrase" },
              to: { type: "string", description: "New trigger phrase" },
            },
            required: ["from", "to"],
            additionalProperties: false,
          },
        },
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Trigger phrases of snippets to delete",
        },
      },
      additionalProperties: false,
    },
    readOnly: false,

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const current = actions.getSnippets();
      const keyOf = (s: Snippet) => normalizeTrigger(s.trigger);
      const currentByKey = new Map(current.map((s) => [keyOf(s), s]));

      const rawAdd = parseSnippetInputs(args.add);
      const explicitAddKeys = new Set(rawAdd.map(keyOf));
      const requestedRenames = parseSnippetRenames(args.rename);
      const matchedRenames: Array<{ from: string; to: string; replacement: string }> = [];
      const missingRenames: string[] = [];

      for (const pair of requestedRenames) {
        const existing = currentByKey.get(normalizeTrigger(pair.from));
        if (!existing) {
          missingRenames.push(pair.from);
          continue;
        }
        matchedRenames.push({
          from: existing.trigger,
          to: pair.to,
          replacement: existing.replacement,
        });
      }

      const renameRemoveKeys = new Set(matchedRenames.map((r) => normalizeTrigger(r.from)));
      const renameAdditions: Snippet[] = matchedRenames
        .filter((r) => !explicitAddKeys.has(normalizeTrigger(r.to)))
        .map((r) => ({ trigger: r.to, replacement: r.replacement }));
      const add = [...renameAdditions, ...rawAdd];
      const addKeys = new Set(add.map(keyOf));

      const requestedRemove = cleanWordList(args.remove);
      const removeKeys = new Set(requestedRemove.map(normalizeTrigger));
      const allDropKeys = new Set([...removeKeys, ...renameRemoveKeys]);

      const removed = current.filter((s) => removeKeys.has(keyOf(s))).map((s) => s.trigger);
      const renamedTargetKeys = new Set(
        matchedRenames
          .filter((r) => normalizeTrigger(r.from) !== normalizeTrigger(r.to))
          .map((r) => normalizeTrigger(r.to))
      );
      const replaced = current
        .filter((s) => addKeys.has(keyOf(s)) && !renameRemoveKeys.has(keyOf(s)))
        .map((s) => s.trigger);
      const notFound = cleanWordList([
        ...requestedRemove.filter((t) => !currentByKey.has(normalizeTrigger(t))),
        ...missingRenames,
      ]);

      if (add.length === 0 && removed.length === 0 && matchedRenames.length === 0) {
        return {
          success: false,
          data: null,
          displayText: notFound.length
            ? `No snippet with trigger ${quoteList(notFound)}`
            : `Nothing to change: each snippet needs a trigger of at most ${MAX_SNIPPET_TRIGGER_LENGTH} characters and replacement text`,
        };
      }

      const kept = current.filter((s) => !allDropKeys.has(keyOf(s)) && !addKeys.has(keyOf(s)));
      actions.setSnippets([...kept, ...add]);

      const replacedKeys = new Set(replaced.map(normalizeTrigger));
      const added = add
        .map((s) => s.trigger)
        .filter(
          (t) =>
            !replacedKeys.has(normalizeTrigger(t)) && !renamedTargetKeys.has(normalizeTrigger(t))
        );
      const renamed = matchedRenames.map(({ from, to }) => ({ from, to }));
      const summary = [
        added.length ? `Added ${quoteList(added)}` : "",
        replaced.length ? `Replaced ${quoteList(replaced)}` : "",
        renamed.length
          ? `Renamed ${renamed.map(({ from, to }) => `"${from}" → "${to}"`).join(", ")}`
          : "",
        removed.length ? `Removed ${quoteList(removed)}` : "",
      ].filter(Boolean);
      return {
        success: true,
        data: {
          added,
          replaced,
          removed,
          notFound,
          ...(renamed.length > 0 ? { renamed } : {}),
        },
        displayText: summary.join("; "),
      };
    },
  };
}
