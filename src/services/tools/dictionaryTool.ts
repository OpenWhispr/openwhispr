import { dictionaryWordKey as key } from "../../utils/snippets";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export interface DictionaryActions {
  getDictionary(): string[];
  updateDictionary(changes: { add: string[]; remove: string[] }): void;
}

export const cleanWordList = (values: unknown): string[] =>
  Array.isArray(values)
    ? [
        ...new Set(
          values
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean)
        ),
      ]
    : [];

const quoteList = (words: string[]) => words.map((word) => `"${word}"`).join(", ");

function parseReplacePairs(values: unknown): Array<{ from: string; to: string }> {
  if (!Array.isArray(values)) return [];
  const pairs: Array<{ from: string; to: string }> = [];
  for (const entry of values) {
    const raw = entry as { from?: unknown; to?: unknown } | null;
    const from = typeof raw?.from === "string" ? raw.from.trim() : "";
    const to = typeof raw?.to === "string" ? raw.to.trim() : "";
    if (from && to && from !== to) pairs.push({ from, to });
  }
  return pairs;
}

export function createListDictionaryTool(actions: DictionaryActions): ToolDefinition {
  return {
    name: "list_dictionary",
    description:
      "List or search the user's custom dictionary (separate from snippet triggers), including duplicate diagnostics.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive substring to filter dictionary entries",
        },
      },
      additionalProperties: false,
    },
    readOnly: true,

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
      const query = key(rawQuery);
      const matches = (word: string) => !query || key(word).includes(query);

      const all = actions.getDictionary();
      const words = all.filter(matches);
      const data = JSON.stringify({
        count: all.length,
        ...(rawQuery ? { query: rawQuery } : {}),
        words,
      });

      const displayText = rawQuery
        ? `Found ${words.length} dictionary ${words.length === 1 ? "word" : "words"} matching "${rawQuery}"`
        : `Dictionary: ${all.length} ${all.length === 1 ? "word" : "words"}`;

      return { success: true, data, displayText };
    },
  };
}

export function createUpdateDictionaryTool(actions: DictionaryActions): ToolDefinition {
  return {
    name: "update_dictionary",
    description:
      "Add, edit/replace, or remove words in the user's custom dictionary: the names, jargon, and terms transcription must spell exactly. Pass replace (or remove + add together) to fix an existing entry's spelling or casing.",
    parameters: {
      type: "object",
      properties: {
        add: {
          type: "array",
          items: { type: "string" },
          description: "Words or short phrases to add",
        },
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Existing dictionary words to remove",
        },
        replace: {
          type: "array",
          description: "Existing dictionary entries to edit or respell in place",
          items: {
            type: "object",
            properties: {
              from: { type: "string", description: "Existing word in the dictionary" },
              to: { type: "string", description: "Updated spelling or phrase" },
            },
            required: ["from", "to"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    readOnly: false,

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      // Stored spellings by key: the store and SQLite match removals by
      // toLowerCase only, so a removal must name the spelling as stored (an NFD
      // "Café" is not removed by an NFC one).
      const storedByKey = new Map<string, string[]>();
      for (const word of actions.getDictionary()) {
        const wordKey = key(word);
        storedByKey.set(wordKey, [...(storedByKey.get(wordKey) ?? []), word]);
      }
      const has = (word: string) => storedByKey.has(key(word));

      const replacePairs = parseReplacePairs(args.replace);
      const matchedReplaces = replacePairs.filter((pair) => has(pair.from));
      const missingReplaces = replacePairs.filter((pair) => !has(pair.from)).map((p) => p.from);

      const requestedAdd = cleanWordList([
        ...(Array.isArray(args.add) ? args.add : []),
        ...matchedReplaces.map((pair) => pair.to),
      ]);
      const requestedRemove = cleanWordList([
        ...(Array.isArray(args.remove) ? args.remove : []),
        ...matchedReplaces.map((pair) => pair.from),
      ]);
      const remove = [
        ...new Set(requestedRemove.filter(has).flatMap((word) => storedByKey.get(key(word)) ?? [])),
      ];
      const notFound = cleanWordList([
        ...requestedRemove.filter((word) => !has(word)),
        ...missingReplaces,
      ]);
      // Removals apply first, so a respelling in one call ("Acme" → "ACME") adds
      // the new spelling.
      const removedKeys = new Set(requestedRemove.map(key));
      const presentAfterRemovals = (word: string): boolean =>
        has(word) && !removedKeys.has(key(word));
      const add = requestedAdd.filter((word) => !presentAfterRemovals(word));
      const alreadyPresent = requestedAdd.filter(presentAfterRemovals);

      if (add.length === 0 && remove.length === 0) {
        const reasons = [
          notFound.length ? `Not in the dictionary: ${quoteList(notFound)}` : "",
          alreadyPresent.length ? `Already in the dictionary: ${quoteList(alreadyPresent)}` : "",
        ].filter(Boolean);
        return {
          success: false,
          data: null,
          displayText: reasons.join(". ") || "Nothing to change",
        };
      }

      actions.updateDictionary({ add, remove });
      const summary = [
        add.length ? `Added ${quoteList(add)}` : "",
        remove.length ? `Removed ${quoteList(remove)}` : "",
      ].filter(Boolean);
      return {
        success: true,
        data: { added: add, removed: remove, alreadyPresent, notFound },
        displayText: summary.join("; "),
      };
    },
  };
}
