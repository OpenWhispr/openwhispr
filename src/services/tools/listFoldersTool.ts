import type { ToolDefinition, ToolResult } from "./ToolRegistry";
import type { NoteScope } from "./noteScope";
import { joinFolderPath } from "../../components/notes/shared";

/** list_folders, listing only the folders of spaces in `scope`. */
export function createListFoldersTool(scope: NoteScope): ToolDefinition {
  const spaceIds = new Set(scope.spaceIds);
  return {
    name: "list_folders",
    description:
      'List all available note folders and, for a subfolder, its parent folder. Use before create_note or update_note to reuse an existing folder instead of creating a near-duplicate. Their folder argument takes a subfolder\'s plain name or its "Parent / Child" label.',
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    readOnly: true,

    async execute(): Promise<ToolResult> {
      try {
        const [allFolders, rawCounts] = await Promise.all([
          window.electronAPI.getFolders(),
          window.electronAPI.getFolderNoteCounts?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        const folders = allFolders.filter((folder) => spaceIds.has(folder.space_id));
        const countByFolderId = rawCounts
          ? new Map(
              rawCounts
                .filter((row) => row.folder_id != null && spaceIds.has(row.space_id))
                .map((row) => [row.folder_id as number, row.count])
            )
          : null;
        const folderNameById = new Map(folders.map((f) => [f.id, f.name]));
        const data = folders.map((f) => ({
          id: f.id,
          name: f.name,
          parent:
            f.parent_folder_id == null ? null : (folderNameById.get(f.parent_folder_id) ?? null),
          ...(countByFolderId ? { note_count: countByFolderId.get(f.id) ?? 0 } : {}),
          ...(f.is_default ? { is_default: true } : {}),
        }));
        const displayText = data.length
          ? `Folders: ${data
              .map((f) => (f.parent ? joinFolderPath(f.parent, f.name) : f.name))
              .join(", ")}`
          : "No folders";
        return { success: true, data, displayText };
      } catch (error) {
        return {
          success: false,
          data: null,
          displayText: `Failed to list folders: ${(error as Error).message}`,
        };
      }
    },
  };
}
