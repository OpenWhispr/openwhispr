import type { ContainerScope } from "../../types/chat";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { availableFolders, findFolder, folderLabels } from "./utils";
import { withoutAttendeesFence } from "../../utils/noteAttendees";

export const MAX_CONTENT_LENGTH = 500;

const MAX_SEARCH_LIMIT = 50;
const CANCELLED_SEARCH: ToolResult = { success: false, data: null, displayText: "" };

interface SearchToolOptions {
  /** Pins every search to this container; the LLM's folder arg is dropped. */
  fixedScope?: ContainerScope;
  /** The spaces search reads. A note anywhere else never reaches the model. */
  scopeSpaceIds: readonly number[];
}

export function createSearchNotesTool(options: SearchToolOptions): ToolDefinition {
  const { fixedScope } = options;
  const scopeSpaceIds = new Set(options.scopeSpaceIds);

  const scopeParameters = fixedScope
    ? {}
    : {
        folder: {
          type: "string",
          description:
            'Optional folder name or "Parent / Child" label to restrict the search to one folder.',
        },
      };

  return {
    name: "search_notes",
    description: fixedScope
      ? "Search the notes in the folder the user is currently viewing, using semantic search. Understands meaning and context, not just keywords. Returns matching notes with title, date, relevance score and a preview of content."
      : "Search the user's notes using semantic search. Understands meaning and context, not just keywords. Pass folder to narrow the search. Returns matching notes with title, date, folder and a preview of content.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "A few topic keywords, not the full question. For questions about plan costs or prices, search for pricing.",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default 5)",
        },
        ...scopeParameters,
      },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: true,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const isCurrent = (): boolean => !context?.signal.aborted;
      if (!isCurrent()) return CANCELLED_SEARCH;
      const query = args.query as string;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_SEARCH_LIMIT)
          : 5;
      const folderName = fixedScope
        ? undefined
        : typeof args.folder === "string" && args.folder.trim()
          ? args.folder.trim()
          : undefined;

      let searchSpaceIds = fixedScope
        ? scopeSpaceIds.has(fixedScope.spaceId)
          ? [fixedScope.spaceId]
          : []
        : [...scopeSpaceIds];
      let folderId = fixedScope?.folderId ?? null;
      if (folderName) {
        const candidateFolders = ((await window.electronAPI.getFolders?.()) ?? []).filter((f) =>
          searchSpaceIds.includes(f.space_id)
        );
        if (!isCurrent()) return CANCELLED_SEARCH;
        const matchedFolder = findFolder(candidateFolders, folderName);
        if (!matchedFolder) {
          return {
            success: false,
            data: null,
            displayText: `Folder "${folderName}" not found. ${availableFolders(candidateFolders)}`,
          };
        }
        folderId = matchedFolder.id;
        searchSpaceIds = [matchedFolder.space_id];
      }

      const strategies: Array<() => Promise<ToolResult>> = [true, false].map(
        (semantic) => () =>
          executeLocalSearch(query, limit, semantic, searchSpaceIds, folderId, isCurrent)
      );

      for (let i = 0; i < strategies.length; i++) {
        if (!isCurrent()) return CANCELLED_SEARCH;
        try {
          const result = await strategies[i]();
          if (!isCurrent()) return CANCELLED_SEARCH;
          if (Array.isArray(result.data) && result.data.length === 0 && i < strategies.length - 1)
            continue;
          return result;
        } catch (error) {
          if (!isCurrent()) return CANCELLED_SEARCH;
          if (i === strategies.length - 1) {
            return {
              success: false,
              data: null,
              displayText: `Failed to search notes: ${(error as Error).message}`,
            };
          }
        }
      }

      return { success: false, data: null, displayText: "No search strategies available" };
    },
  };
}

function summaryText(count: number, query: string, semantic: boolean): string {
  if (count === 0) return `No notes found for "${query}"`;
  return `Found ${count} note${count === 1 ? "" : "s"} for "${query}"${semantic ? " (semantic search)" : ""}`;
}

async function executeLocalSearch(
  query: string,
  limit: number,
  semantic: boolean,
  spaceIds: number[],
  folderId: number | null,
  isCurrent: () => boolean
): Promise<ToolResult> {
  const notes = semantic
    ? await window.electronAPI.semanticSearchNotes(query, limit, null, folderId, spaceIds)
    : await window.electronAPI.searchNotes(query, limit, null, folderId, spaceIds);

  if (!isCurrent()) return CANCELLED_SEARCH;
  const inScope = notes.filter((note) => spaceIds.includes(note.space_id));
  const rawFolders = window.electronAPI.getFolders
    ? await window.electronAPI.getFolders().catch(() => null)
    : null;
  if (!isCurrent()) return CANCELLED_SEARCH;
  const labelByFolderId = rawFolders
    ? new Map(
        folderLabels(rawFolders.filter((f) => spaceIds.includes(f.space_id))).map(
          ({ folder, label }) => [folder.id, label]
        )
      )
    : null;
  const results = inScope.map((note) => ({
    id: note.id,
    title: withoutAttendeesFence(note.title),
    date: note.created_at,
    type: note.note_type,
    ...(labelByFolderId
      ? { folder: note.folder_id == null ? null : (labelByFolderId.get(note.folder_id) ?? null) }
      : {}),
    content: withoutAttendeesFence(
      (note.enhanced_content || note.content).slice(0, MAX_CONTENT_LENGTH)
    ),
  }));

  return {
    success: true,
    data: results,
    displayText: summaryText(results.length, query, semantic),
  };
}
