import logger from "../../utils/logger";
import { dictionaryWordKey as key } from "../../utils/snippets";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export interface SharedDictionaryWord {
  id: string;
  word: string;
  reachesPrompt: boolean;
}

export interface DictionaryActions {
  getDictionary(): string[];
  updateDictionary(changes: { add: string[]; remove: string[] }): void;
  // Shared words that apply to the user right now. Async because the shared
  // mirror lives in the main process, behind IPC.
  getSharedWords(): Promise<SharedDictionaryWord[]>;
  // A teammate's word is only ever hidden for the user, never deleted.
  hideSharedWords(ids: string[]): Promise<void>;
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

const normalizeQuery = (value: unknown): string =>
  typeof value === "string" ? value.trim().normalize("NFC").toLowerCase() : "";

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
      "List or search the user's custom dictionary (personal words and active team-shared words, separate from snippet triggers), including duplicate and prompt-cap diagnostics.",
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
      const query = normalizeQuery(args.query);
      const matches = (word: string) =>
        !query || word.normalize("NFC").toLowerCase().includes(query);

      const personalAll = actions.getDictionary();
      const sharedEntries = (await actions.getSharedWords?.()) ?? [];

      const sharedByKey = new Map<string, { word: string; reachesPrompt: boolean }>();
      for (const entry of sharedEntries) {
        const wordKey = key(entry.word);
        const existing = sharedByKey.get(wordKey);
        if (!existing || (!existing.reachesPrompt && entry.reachesPrompt)) {
          sharedByKey.set(wordKey, { word: entry.word, reachesPrompt: entry.reachesPrompt });
        }
      }

      const personal = personalAll.filter(matches);
      const shared = [...sharedByKey.values()].filter((entry) => matches(entry.word));
      const overlappingWithShared = personal.filter((word) => sharedByKey.has(key(word)));
      const excludedByPromptCapCount = [...sharedByKey.values()].filter(
        (entry) => !entry.reachesPrompt
      ).length;

      const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
      const data = JSON.stringify({
        personalCount: personalAll.length,
        sharedCount: sharedByKey.size,
        excludedByPromptCapCount,
        ...(rawQuery ? { query: rawQuery } : {}),
        personal,
        shared: shared.map((entry) => ({
          word: entry.word,
          reachesPrompt: entry.reachesPrompt,
        })),
        ...(overlappingWithShared.length > 0 ? { overlappingWithShared } : {}),
      });

      const total = personal.length + shared.length;
      const displayText = rawQuery
        ? `Found ${total} dictionary ${total === 1 ? "word" : "words"} matching "${rawQuery}"`
        : sharedByKey.size > 0
          ? `Dictionary: ${personalAll.length} personal, ${sharedByKey.size} team shared`
          : `Dictionary: ${personalAll.length} ${personalAll.length === 1 ? "word" : "words"}`;

      return { success: true, data, displayText };
    },
  };
}

export function createUpdateDictionaryTool(actions: DictionaryActions): ToolDefinition {
  return {
    name: "update_dictionary",
    description:
      "Add, edit/replace, or remove words in the user's custom dictionary: the names, jargon, and terms transcription must spell exactly. Pass replace (or remove + add together) to fix an existing entry's spelling or casing. Words a teammate shared with the team are not the user's to delete: removing or replacing one hides the shared word for the user.",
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
      const sharedEntries = await actions.getSharedWords();
      const sharedPromptKeys = new Set(
        sharedEntries.filter((entry) => entry.reachesPrompt).map((entry) => key(entry.word))
      );
      const sharedIdsByWord = new Map<string, string[]>();
      for (const { id, word } of sharedEntries) {
        const wordKey = key(word);
        sharedIdsByWord.set(wordKey, [...(sharedIdsByWord.get(wordKey) ?? []), id]);
      }
      const inPersonal = (word: string) => storedByKey.has(key(word));
      const inShared = (word: string) => sharedIdsByWord.has(key(word));
      const has = (word: string) => inPersonal(word) || inShared(word);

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
        ...new Set(
          requestedRemove.filter(inPersonal).flatMap((word) => storedByKey.get(key(word)) ?? [])
        ),
      ];
      // Independent of Personal: a shared copy keeps applying after the Personal one goes.
      const hidden = requestedRemove.filter(inShared);
      const notFound = cleanWordList([
        ...requestedRemove.filter((word) => !has(word)),
        ...missingReplaces,
      ]);
      // Removals apply first, so a respelling in one call ("Acme" → "ACME") adds
      // the new spelling. Added words always land in Personal; one a teammate
      // still shares counts as present only if it reaches a prompt.
      const removedKeys = new Set(requestedRemove.map(key));
      const presentAfterRemovals = (word: string): boolean =>
        (inPersonal(word) || sharedPromptKeys.has(key(word))) && !removedKeys.has(key(word));
      const add = requestedAdd.filter((word) => !presentAfterRemovals(word));
      const alreadyPresent = requestedAdd.filter(presentAfterRemovals);

      if (add.length === 0 && remove.length === 0 && hidden.length === 0) {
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

      if (hidden.length > 0) {
        const ids = hidden.flatMap((word) => sharedIdsByWord.get(key(word)) ?? []);
        try {
          await actions.hideSharedWords(ids);
        } catch (error) {
          logger.warn(
            "Failed to hide shared dictionary words for the assistant",
            { error: (error as Error)?.message },
            "dictionary"
          );
          const appliedCount = (error as { appliedCount?: number } | null)?.appliedCount ?? 0;
          return {
            success: false,
            data: null,
            displayText:
              `Could not hide ${quoteList(hidden)} from the shared dictionary. ` +
              (appliedCount > 0
                ? "Some were hidden; the rest of the request was not applied"
                : "Nothing was changed"),
          };
        }
      }

      if (add.length > 0 || remove.length > 0) actions.updateDictionary({ add, remove });
      const isHidden = new Set(hidden.map(key));
      const removedAndHidden = remove.filter((word) => isHidden.has(key(word)));
      const removedOnly = remove.filter((word) => !isHidden.has(key(word)));
      const hiddenOnly = hidden.filter((word) => !inPersonal(word));
      const summary = [
        add.length ? `Added ${quoteList(add)}` : "",
        removedOnly.length ? `Removed ${quoteList(removedOnly)}` : "",
        removedAndHidden.length
          ? `Removed ${quoteList(removedAndHidden)} and hid the shared copy for you`
          : "",
        hiddenOnly.length
          ? `Hidden for you ${quoteList(hiddenOnly)} (shared with your team, so it stays for them)`
          : "",
      ].filter(Boolean);
      return {
        success: true,
        data: { added: add, removed: remove, hidden, alreadyPresent, notFound },
        displayText: summary.join("; "),
      };
    },
  };
}
